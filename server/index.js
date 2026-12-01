import express from 'express';
import pg from 'pg';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import bcrypt from 'bcrypt';
import fs from 'fs';
import crypto from 'crypto';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In-Memory store for offline/local development without Postgres DB
const inMemoryStore = {
    users: [
        { id: 1, username: 'admin', password: '', role: 'master', email: 'admin@ctdi.com', receive_dni_emails: true }
    ],
    declarations: [],
    auditLogs: []
};
bcrypt.hash('admin123', 10).then(hash => {
    inMemoryStore.users[0].password = hash;
});

const app = express();
const port = process.env.PORT || 3000;

// Confia no proxy reverso (Nginx, CapRover, Docker) para identificar o IP real do cliente
app.set('trust proxy', 1);

// Middleware
app.use(helmet({
    contentSecurityPolicy: false, // For easier dev, can be tightened later
    crossOriginEmbedderPolicy: false
}));
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Global Rate Limiter
const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_MAX) || 1500,
    message: { error: 'Muitas requisições deste IP, tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
        // Ignora rate limit em ambiente de desenvolvimento local
        return process.env.NODE_ENV !== 'production' && (req.ip === '127.0.0.1' || req.ip === '::1' || req.ip === '::ffff:127.0.0.1');
    }
});
app.use(globalLimiter);

// Strict Rate Limiter for Auth/Email
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.AUTH_RATE_LIMIT_MAX) || 30, // 30 attempts allowed
    message: { error: 'Limite de tentativas atingido. Tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// HTML Sanitizer for Emails
const escapeHtml = (unsafe) => {
    return (unsafe || '')
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
};

// Header username decoder (handles UTF-8 & URL encoding)
const parseUsernameHeader = (headerValue, defaultVal = 'desconhecido') => {
    if (!headerValue) return defaultVal;
    let decoded = headerValue;
    try {
        decoded = decodeURIComponent(headerValue);
    } catch (e) {}
    try {
        const latinToUtf8 = Buffer.from(decoded, 'latin1').toString('utf8');
        if (latinToUtf8 && !latinToUtf8.includes('\ufffd')) {
            decoded = latinToUtf8;
        }
    } catch (e) {}
    return decoded.trim();
};

// Database connection
const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: (process.env.DATABASE_URL?.includes('localhost') ||
        process.env.DATABASE_URL?.includes('srv-captain') ||
        process.env.PGSSLMODE === 'disable')
        ? false : { rejectUnauthorized: false }
});

// Ensure request_number, extra metadata columns, and atomic sequence exist
try {
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS request_number VARCHAR(50)');
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS ship_to_address_to VARCHAR(255)');
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS employee_email VARCHAR(255)');
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS delivery_date VARCHAR(50)');
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS request_type VARCHAR(50)');
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS priority VARCHAR(50)');
    await pool.query('ALTER TABLE declarations ADD COLUMN IF NOT EXISTS legal_hold VARCHAR(50)');
    
    // Auth columns
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token VARCHAR(255)');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expiry TIMESTAMP');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS receive_dni_emails BOOLEAN DEFAULT FALSE');
    
    // Atomic sequence for declaration numbers
    await pool.query('CREATE SEQUENCE IF NOT EXISTS declaration_number_seq');

    // Sync sequence with the current highest number
    await pool.query(`
        DO $$
        DECLARE
            max_num INTEGER;
            curr_seq BIGINT;
        BEGIN
            SELECT COALESCE(MAX(CAST(number AS INTEGER)), 21524) INTO max_num
            FROM declarations
            WHERE number ~ '^[0-9]+$';

            SELECT last_value INTO curr_seq FROM declaration_number_seq;

            IF curr_seq IS NULL OR curr_seq <= max_num THEN
                PERFORM setval('declaration_number_seq', max_num, true);
            END IF;
        END $$;
    `);

    // Resolve any historical duplicates before applying UNIQUE constraint
    await pool.query(`
        DO $$
        DECLARE
            r RECORD;
            new_num BIGINT;
            formatted_new_num VARCHAR(20);
        BEGIN
            FOR r IN 
                SELECT id, number, created_at, 
                       ROW_NUMBER() OVER (PARTITION BY number ORDER BY created_at ASC) as rn
                FROM declarations
                WHERE number IS NOT NULL
            LOOP
                IF r.rn > 1 THEN
                    SELECT nextval('declaration_number_seq') INTO new_num;
                    formatted_new_num := LPAD(new_num::TEXT, 8, '0');
                    UPDATE declarations SET number = formatted_new_num WHERE id = r.id;
                END IF;
            END LOOP;
        END $$;
    `);

    // Apply strict UNIQUE constraint on declaration number
    try {
        await pool.query('ALTER TABLE declarations ADD CONSTRAINT unique_declaration_number UNIQUE (number)');
    } catch (constraintErr) {
        if (!constraintErr.message.includes('already exists')) {
            console.warn('Could not add UNIQUE constraint:', constraintErr.message);
        }
    }
} catch (err) {
    console.warn('Could not ensure columns/sequence:', err.message);
}

// Email Transporter Configuration
const smtpPort = parseInt(process.env.SMTP_PORT || '587', 10);
const smtpSecure = process.env.SMTP_SECURE === 'true' || smtpPort === 465;

const transportOptions = {
    host: process.env.SMTP_HOST || 'srv-captain--mailserver',
    port: smtpPort,
    secure: smtpSecure,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    tls: {
        rejectUnauthorized: false,
        minVersion: 'TLSv1'
    }
};

if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    transportOptions.auth = {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
    };
}

const transporter = nodemailer.createTransport(transportOptions);
const getSmtpFromAddress = () => process.env.SMTP_FROM || process.env.SMTP_USER || 'contato@ehspro.com.br';

const sendEmail = async (to, subject, html) => {
    try {
        await transporter.sendMail({
            from: `"DocTransporte" <${getSmtpFromAddress()}>`,
            to,
            subject,
            html
        });
        console.log(`Email enviado para ${to}`);
    } catch (err) {
        console.error('Erro ao enviar e-mail:', err);
    }
};

// Helper for Audit Logs
const createLog = async (username, action, entity, entityId, details) => {
    try {
        await pool.query(
            'INSERT INTO audit_logs (username, action, entity, entity_id, details) VALUES ($1, $2, $3, $4, $5)',
            [username, action, entity, entityId, details]
        );
    } catch (err) {
        console.error('Error creating log:', err);
    }
};

// Auth Route
app.use('/api/forgot-password', authLimiter);
app.use('/api/reset-password', authLimiter);
app.post('/api/login', authLimiter, async (req, res) => {
    const { username, password } = req.body;
    try {
        // Agora aceita username OU email
        const result = await pool.query('SELECT * FROM users WHERE username = $1 OR email = $1', [username]);
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Usuário ou senha inválidos' });
        }

        const user = result.rows[0];
        const validPassword = await bcrypt.compare(password, user.password);

        if (!validPassword) {
            return res.status(401).json({ error: 'Usuário ou senha inválidos' });
        }

        // Return role and USERNAME for frontend logic
        res.json({ success: true, username: user.username, role: user.role || 'user' });
    } catch (err) {
        console.warn('Database login failed, trying memory fallback:', err.message);
        const user = inMemoryStore.users.find(u => u.username === username || u.email === username);
        if (user) {
            const validPassword = await bcrypt.compare(password, user.password);
            if (validPassword) {
                return res.json({ success: true, username: user.username, role: user.role || 'user' });
            }
        }
        res.status(401).json({ error: 'Usuário ou senha inválidos' });
    }
});

// Temporary Setup Route (Visit this once in browser to create admin user)
app.get('/api/setup-admin', async (req, res) => {
    try {
        const hashedPassword = await bcrypt.hash('admin123', 10);
        await pool.query(
            `INSERT INTO users (username, password, role, email) VALUES ($1, $2, $3, $4)
             ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password, role = EXCLUDED.role, email = EXCLUDED.email`,
            ['admin', hashedPassword, 'master', 'dsantos@ctdi.com']
        );
        res.send('Usuário administrador criado/atualizado com sucesso! Agora você pode logar com admin / admin123 e o e-mail dsantos@ctdi.com está vinculado.');
    } catch (err) {
        console.error(err);
        res.status(500).send('Erro ao criar admin: ' + err.message);
    }
});

// Diagnostic route for SMTP email delivery
app.get('/api/test-email', async (req, res) => {
    let targetEmail = (req.query.to || '').toString().trim();
    if (targetEmail && !targetEmail.includes('@')) {
        try {
            const uRes = await pool.query(
                'SELECT email FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)',
                [targetEmail]
            );
            targetEmail = (uRes.rows[0]?.email || '').trim();
        } catch (_) {
            targetEmail = '';
        }
    }
    if (!targetEmail || !targetEmail.includes('@')) {
        targetEmail = (process.env.SMTP_FROM && process.env.SMTP_FROM.includes('@'))
            ? process.env.SMTP_FROM
            : (process.env.SMTP_USER && process.env.SMTP_USER.includes('@') ? process.env.SMTP_USER : '');
    }

    const diagnostics = {
        timestamp: new Date().toISOString(),
        version: '1.4.0-email-diagnostics',
        environment: process.env.NODE_ENV || 'development',
        smtpConfig: {
            host: process.env.SMTP_HOST || 'srv-captain--mailserver (padrão CapRover)',
            port: smtpPort,
            secure: smtpSecure,
            userConfigured: !!process.env.SMTP_USER,
            user: process.env.SMTP_USER ? `${process.env.SMTP_USER.slice(0, 3)}***@***` : '(variável SMTP_USER não definida no servidor)',
            from: getSmtpFromAddress(),
            passConfigured: !!process.env.SMTP_PASS,
        },
        smtpConnectionTest: null,
        sendTestResult: null,
        activeDniSubscribersInDatabase: []
    };

    // 1. Consultar assinantes no banco
    try {
        const subRes = await pool.query("SELECT id, username, email, receive_dni_emails FROM users WHERE receive_dni_emails = true");
        diagnostics.activeDniSubscribersInDatabase = subRes.rows;
    } catch (e) {
        diagnostics.activeDniSubscribersInDatabase = `Erro ao consultar DB: ${e.message}`;
    }

    // 2. Testar conexão e envio em uma única sessão SMTP (evita bloqueio de login simultâneo em servidores como UOL Host)
    if (targetEmail && targetEmail.includes('@')) {
        try {
            const info = await transporter.sendMail({
                from: `"DNIGen Teste" <${getSmtpFromAddress()}>`,
                to: targetEmail,
                subject: 'Teste de Envio de E-mail - DNIGen',
                text: `Este é um e-mail de teste disparado pelo diagnóstico do DNIGen em ${new Date().toLocaleString('pt-BR')}. Se você recebeu isso, o envio está 100% operacional!`
            });
            diagnostics.smtpConnectionTest = {
                status: 'CONECTADO COM SUCESSO',
                details: 'O servidor backend conectou, autenticou e enviou o e-mail com sucesso.'
            };
            diagnostics.sendTestResult = {
                status: 'ENVIADO COM SUCESSO',
                recipient: targetEmail,
                messageId: info.messageId,
                accepted: info.accepted,
                rejected: info.rejected
            };
        } catch (sendErr) {
            diagnostics.smtpConnectionTest = {
                status: 'FALHA DE CONEXÃO SMTP',
                code: sendErr.code,
                command: sendErr.command,
                response: sendErr.response,
                responseCode: sendErr.responseCode,
                message: sendErr.message
            };
            diagnostics.sendTestResult = {
                status: 'FALHA NO ENVIO',
                recipient: targetEmail,
                code: sendErr.code,
                command: sendErr.command,
                response: sendErr.response,
                message: sendErr.message
            };
        }
    } else {
        try {
            await transporter.verify();
            diagnostics.smtpConnectionTest = {
                status: 'CONECTADO COM SUCESSO',
                details: 'O servidor backend conseguiu se conectar e autenticar com o servidor SMTP.'
            };
        } catch (verifyErr) {
            diagnostics.smtpConnectionTest = {
                status: 'FALHA DE CONEXÃO SMTP',
                code: verifyErr.code,
                command: verifyErr.command,
                response: verifyErr.response,
                responseCode: verifyErr.responseCode,
                message: verifyErr.message
            };
        }
        diagnostics.sendTestResult = 'Nenhum e-mail de destino fornecido. Passe ?to=seu-email@ctdi.com na URL para disparar um e-mail de teste real.';
    }

    res.json(diagnostics);
});

app.get('/api/setup-audit', async (req, res) => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS audit_logs (
                id SERIAL PRIMARY KEY,
                username VARCHAR(50),
                action VARCHAR(20),
                entity VARCHAR(50),
                entity_id VARCHAR(50),
                details TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
        `);
        res.send('Tabela audit_logs criada com sucesso!');
    } catch (err) {
        console.error(err);
        res.status(500).send('Erro ao criar tabela de logs: ' + err.message);
    }
});

// Routes
app.get('/api/declarations/next-number', async (req, res) => {
    try {
        await pool.query(`
            DO $$
            DECLARE
                max_num INTEGER;
                curr_seq BIGINT;
            BEGIN
                SELECT COALESCE(MAX(CAST(number AS INTEGER)), 21524) INTO max_num
                FROM declarations
                WHERE number ~ '^[0-9]+$';

                SELECT last_value INTO curr_seq FROM declaration_number_seq;

                IF curr_seq IS NULL OR curr_seq < max_num THEN
                    PERFORM setval('declaration_number_seq', max_num, true);
                END IF;
            END $$;
        `);
        const result = await pool.query("SELECT nextval('declaration_number_seq') AS next_num");
        const nextNum = parseInt(result.rows[0].next_num, 10);
        res.json({ nextNumber: nextNum });
    } catch (err) {
        console.warn('Database nextval failed, using fallback query:', err.message);
        try {
            const result = await pool.query("SELECT number FROM declarations WHERE number ~ '^[0-9]+$' ORDER BY CAST(number AS INTEGER) DESC LIMIT 1");
            let nextNum = 21525; // default fallback if empty
            if (result.rows.length > 0) {
                const lastNum = parseInt(result.rows[0].number, 10);
                if (!isNaN(lastNum)) {
                    nextNum = lastNum + 1;
                }
            }
            res.json({ nextNumber: nextNum });
        } catch (tableErr) {
            console.warn('Database next number fetch failed, using memory fallback:', tableErr.message);
            let nextNum = 21525;
            if (inMemoryStore.declarations.length > 0) {
                const numbers = inMemoryStore.declarations.map(d => parseInt(d.number, 10)).filter(n => !isNaN(n));
                if (numbers.length > 0) {
                    nextNum = Math.max(...numbers) + 1;
                }
            }
            res.json({ nextNumber: nextNum });
        }
    }
});

app.get('/api/declarations/check-request', async (req, res) => {
    const reqNum = (req.query.requestNumber || '').toString().trim();
    const excludeId = (req.query.excludeId || '').toString().trim();
    if (!reqNum) {
        return res.json({ exists: false, declarations: [] });
    }
    try {
        const result = await pool.query(
            `SELECT id, number, date, request_number, sender, equipment, created_at
             FROM declarations
             WHERE UPPER(TRIM(request_number)) = UPPER($1)
               AND ($2 = '' OR id::text <> $2)
             ORDER BY created_at DESC`,
            [reqNum, excludeId]
        );
        res.json({
            exists: result.rows.length > 0,
            declarations: result.rows.map(r => ({
                id: r.id,
                number: r.number,
                date: r.date,
                requestNumber: r.request_number,
                senderName: r.sender?.name || '',
                companyName: r.sender?.companyName || ''
            }))
        });
    } catch (err) {
        console.warn('Database check-request failed:', err.message);
        const matches = inMemoryStore.declarations.filter(d =>
            (d.requestNumber || '').trim().toUpperCase() === reqNum.toUpperCase() &&
            (!excludeId || d.id !== excludeId)
        );
        res.json({
            exists: matches.length > 0,
            declarations: matches.map(d => ({
                id: d.id,
                number: d.number,
                date: d.date,
                requestNumber: d.requestNumber,
                senderName: d.sender?.name || '',
                companyName: d.sender?.companyName || ''
            }))
        });
    }
});

app.get('/api/declarations', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM declarations ORDER BY created_at DESC');
        // Map database fields to frontend structure
        const declarations = result.rows.map(row => ({
            id: row.id,
            number: row.number,
            date: row.date,
            city: row.city,
            recipient: row.recipient,
            equipment: row.equipment,
            sender: row.sender,
            carrier: row.carrier,
            signatureSender: row.signature_sender,
            signatureCarrier: row.signature_carrier,
            requestNumber: row.request_number,
            shipToAddressTo: row.ship_to_address_to,
            employeeEmail: row.employee_email,
            deliveryDate: row.delivery_date,
            requestType: row.request_type,
            priority: row.priority,
            legalHold: row.legal_hold
        }));
        res.json(declarations);
    } catch (err) {
        console.warn('Database GET failed, using memory fallback:', err.message);
        res.json(inMemoryStore.declarations);
    }
});

app.delete('/api/declarations/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM declarations WHERE id = $1', [id]);
        inMemoryStore.declarations = inMemoryStore.declarations.filter(d => d.id !== id);
        res.json({ success: true });
    } catch (err) {
        console.warn('Database DELETE failed, using memory fallback:', err.message);
        inMemoryStore.declarations = inMemoryStore.declarations.filter(d => d.id !== id);
        res.json({ success: true });
    }
});

app.post('/api/declarations', async (req, res) => {
    const { 
        id, number, date, city, recipient, equipment, sender, carrier, 
        signatureSender, signatureCarrier, requestNumber,
        shipToAddressTo, employeeEmail, deliveryDate, requestType, priority, legalHold,
        pdfBase64, allowDuplicateRequest
    } = req.body;
    
    const newDeclHost = {
        id, number, date, city, recipient, equipment, sender, carrier, 
        signatureSender, signatureCarrier, requestNumber,
        shipToAddressTo, employeeEmail, deliveryDate, requestType, priority, legalHold
    };

    const reqTrim = (requestNumber || '').toString().trim();
    let client = null;

    try {
        client = await pool.connect();
        await client.query('BEGIN');

        // Trava transacional atômica por número de chamado (impede duplicação por duplo clique ou 2 PCs simultâneos)
        if (reqTrim.length > 5) {
            await client.query('SELECT pg_advisory_xact_lock(hashtext(UPPER($1)))', [reqTrim]);
        }

        // Verifica se o registro já existe (edição, assinatura ou reenvio de e-mail)
        const existingById = await client.query('SELECT id, request_number FROM declarations WHERE id::text = $1', [id || '']);
        const isExistingRecord = existingById.rows.length > 0;
        const previousReqTrim = isExistingRecord ? (existingById.rows[0].request_number || '').toString().trim() : '';
        const isSameRequestOnEdit = isExistingRecord && previousReqTrim.toUpperCase() === reqTrim.toUpperCase();

        // Impede gravar um segundo registro para o mesmo chamado a menos que o usuário tenha confirmado explicitamente
        if (!allowDuplicateRequest && reqTrim.length > 5 && !isSameRequestOnEdit) {
            const dupReqCheck = await client.query(
                `SELECT id, number, date, request_number, sender
                 FROM declarations
                 WHERE UPPER(TRIM(request_number)) = UPPER($1)
                   AND id::text <> $2
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [reqTrim, id || '']
            );
            if (dupReqCheck.rows.length > 0) {
                await client.query('ROLLBACK');
                client.release();
                client = null;
                const existing = dupReqCheck.rows[0];
                console.warn('Duplicate request_number blocked in POST:', reqTrim, 'existing DNI:', existing.number);
                return res.status(409).json({
                    error: 'duplicate_request',
                    message: `O chamado ${reqTrim} já possui a DNI #${existing.number}.`,
                    existing: {
                        id: existing.id,
                        number: existing.number,
                        date: existing.date,
                        requestNumber: existing.request_number,
                        senderName: existing.sender?.name || '',
                        companyName: existing.sender?.companyName || ''
                    }
                });
            }
        }

        // Prevent duplicate numbers if a different ID is trying to use the same number
        const dupCheck = await client.query('SELECT id FROM declarations WHERE number = $1 AND id::text <> $2', [number, id || '']);
        if (dupCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            client.release();
            client = null;
            console.warn('Duplicate declaration number detected:', number);
            return res.status(409).json({ error: 'duplicate_number', message: 'Número de declaração já existe.' });
        }

        await client.query(
            `INSERT INTO declarations (
                id, number, date, city, recipient, equipment, sender, carrier, 
                signature_sender, signature_carrier, request_number,
                ship_to_address_to, employee_email, delivery_date, request_type, priority, legal_hold
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
            ON CONFLICT (id) DO UPDATE SET
            number = EXCLUDED.number,
            date = EXCLUDED.date,
            city = EXCLUDED.city,
            recipient = EXCLUDED.recipient,
            equipment = EXCLUDED.equipment,
            sender = EXCLUDED.sender,
            carrier = EXCLUDED.carrier,
            signature_sender = COALESCE(EXCLUDED.signature_sender, declarations.signature_sender),
            signature_carrier = COALESCE(EXCLUDED.signature_carrier, declarations.signature_carrier),
            request_number = EXCLUDED.request_number,
            ship_to_address_to = EXCLUDED.ship_to_address_to,
            employee_email = EXCLUDED.employee_email,
            delivery_date = EXCLUDED.delivery_date,
            request_type = EXCLUDED.request_type,
            priority = EXCLUDED.priority,
            legal_hold = EXCLUDED.legal_hold`,
            [
                id, number, date, city, JSON.stringify(recipient), JSON.stringify(equipment), JSON.stringify(sender), JSON.stringify(carrier), 
                signatureSender, signatureCarrier, requestNumber,
                shipToAddressTo, employeeEmail, deliveryDate, requestType, priority, legalHold
            ]
        );

        await client.query('COMMIT');
        client.release();
        client = null;

        // Log the action
        const usernameForLog = parseUsernameHeader(req.headers['x-username'], 'desconhecido');
        await createLog(usernameForLog, 'CREATE/UPDATE', 'DECLARATION', id, `Declaração Nº ${number}`);

        // Keep PostgreSQL sequence in sync with inserted numbers
        if (/^\d+$/.test(number)) {
            const numInt = parseInt(number, 10);
            try {
                await pool.query(`
                    DO $$
                    DECLARE
                        curr_seq BIGINT;
                    BEGIN
                        SELECT last_value INTO curr_seq FROM declaration_number_seq;
                        IF curr_seq IS NULL OR curr_seq < ${numInt} THEN
                            PERFORM setval('declaration_number_seq', ${numInt}, true);
                        END IF;
                    END $$;
                `);
            } catch (seqErr) {}
        }

        // Also keep inMemoryStore in sync
        const idx = inMemoryStore.declarations.findIndex(d => d.id === id);
        if (idx !== -1) {
            inMemoryStore.declarations[idx] = newDeclHost;
        } else {
            inMemoryStore.declarations.unshift(newDeclHost);
        }

        // Return HTTP 201 immediately so SMTP latency/timeouts never block DNI saving
        res.status(201).json({ success: true, number });

        // Notification Email (Asynchronous in background)
        (async () => {
            try {
                console.log(`Iniciando processo de e-mail para declaração Nº ${number} (Solicitante logado: ${usernameForLog})`);

                // 1. Resolver e-mail do autor / operador interno (usuário logado no sistema):
                // NOTA IMPORTANTE: O e-mail externo do chamado/declaração (employeeEmail) NUNCA é usado como destinatário (Opção 1 - 100% interno).
                let loggedUserEmail = '';
                if (usernameForLog && usernameForLog !== 'desconhecido') {
                    try {
                        const userResult = await pool.query(
                            'SELECT email FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)',
                            [usernameForLog]
                        );
                        loggedUserEmail = (userResult.rows[0]?.email || '').trim().toLowerCase();
                    } catch (dbErr) {
                        console.warn('Database user email fetch failed, using memory fallback:', dbErr.message);
                        const user = inMemoryStore.users.find(u => 
                            u.username?.toLowerCase() === usernameForLog.toLowerCase() || 
                            u.email?.toLowerCase() === usernameForLog.toLowerCase()
                        );
                        loggedUserEmail = (user?.email || '').trim().toLowerCase();
                    }
                }

                if (loggedUserEmail && !loggedUserEmail.includes('@')) {
                    loggedUserEmail = '';
                }

                // 2. Resolver destinatários internos marcados para receber e-mails de DNI (receive_dni_emails = true)
                let dniSubscribers = [];
                try {
                    const recipientsResult = await pool.query("SELECT email FROM users WHERE receive_dni_emails = true");
                    dniSubscribers = [...new Set(recipientsResult.rows
                        .map(r => r.email?.toLowerCase().trim())
                        .filter(e => e && e.includes('@')))];
                } catch (dbErr) {
                    console.warn('Database subscribers fetch failed, using memory fallback:', dbErr.message);
                    dniSubscribers = [...new Set(inMemoryStore.users
                        .filter(u => u.receive_dni_emails && u.email)
                        .map(u => u.email.toLowerCase().trim())
                        .filter(e => e && e.includes('@')))];
                }

                console.log(`[E-mail DNI Nº ${number}] Operador logado: ${usernameForLog} (${loggedUserEmail || 'sem e-mail cadastrado'})`);
                console.log(`[E-mail DNI Nº ${number}] Assinantes internos ativos (${dniSubscribers.length}):`, dniSubscribers);

                // 3. Montar destinatário principal ('to') e cópias ('cc') - 100% INTERNO
                let primaryRecipient = '';
                let secondaryRecipients = [];

                if (loggedUserEmail && loggedUserEmail.includes('@')) {
                    primaryRecipient = loggedUserEmail;
                    // Exclui o autor de CC para evitar duplicidade de envio
                    secondaryRecipients = dniSubscribers.filter(e => e !== loggedUserEmail);
                } else if (dniSubscribers.length > 0) {
                    // Caso o operador logado não possua e-mail, envia diretamente para os assinantes internos
                    primaryRecipient = dniSubscribers[0];
                    secondaryRecipients = dniSubscribers.slice(1);
                }

                if (primaryRecipient) {
                    // Handle filename generation for attachment
                    const months = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
                    const d = new Date();
                    const day = d.getDate().toString().padStart(2, '0');
                    const month = months[d.getMonth()];
                    const year = d.getFullYear().toString().slice(-2);
                    const dateStr = `${day}${month}${year}`;
                    
                    const ritm = requestNumber || 'RITM0000000';
                    const company = sender.companyName || 'GE Vernova';
                    const finalFilename = `SR - ${ritm} - DNI ${number} – ${company} - Reversa – ${dateStr}.pdf`;

                    const emailHtml = `
                        <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background-color: #ffffff; color: #1a202c;">
                            <div style="padding: 25px 0; text-align: center; background: #f8fafc;">
                                <img src="cid:logo" alt="DNIGen" style="height: 45px; width: auto; margin-bottom: 10px;">
                                <h2 style="margin: 0; color: #0f172a; font-size: 18px; font-weight: 800; letter-spacing: -0.025em;">Nova Declaração #DNI ${number}</h2>
                            </div>
                            
                            <div style="padding: 30px;">
                                <p style="margin-top: 0; font-size: 14px; color: #475569;">Olá <strong>${escapeHtml(usernameForLog)}</strong>, os detalhes da nova declaração estão abaixo:</p>
                                
                                <div style="background-color: #f8fafc; border-radius: 8px; padding: 15px; margin: 20px 0;">
                                    <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                                        <tr>
                                            <td style="padding: 4px 0; color: #64748b; font-weight: 600; width: 90px;">RITM:</td>
                                            <td style="padding: 4px 0; color: #0f172a; font-weight: 700;">${escapeHtml(ritm)}</td>
                                        </tr>
                                        <tr>
                                            <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Remetente:</td>
                                            <td style="padding: 4px 0; color: #0f172a; font-weight: 700;">${escapeHtml(sender.name)}</td>
                                        </tr>
                                        <tr>
                                            <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Empresa:</td>
                                            <td style="padding: 4px 0; color: #0f172a; font-weight: 700;">${escapeHtml(company)}</td>
                                        </tr>
                                        <tr>
                                            <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Destinatário:</td>
                                            <td style="padding: 4px 0; color: #0f172a; font-weight: 700;">${escapeHtml(recipient.name)}</td>
                                        </tr>
                                    </table>
                                </div>
                                
                                <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin-bottom: 0; text-align: center;">
                                    Documento PDF oficial anexado. Disponível também no sistema.
                                </p>
                            </div>
                        </div>
                    `;

                    // Resolve logo path (handle both local development and CapRover/production)
                    let logoPath = path.join(__dirname, '../public/LOGOS/LogoPrincipal.png');
                    if (process.env.NODE_ENV === 'production') {
                        logoPath = path.join(__dirname, '../dist/LOGOS/LogoPrincipal.png');
                    }

                    const attachments = [];
                    if (fs.existsSync(logoPath)) {
                        attachments.push({
                            filename: 'logo.png',
                            path: logoPath,
                            cid: 'logo'
                        });
                    } else {
                        console.warn('Logo not found at:', logoPath);
                    }

                    const mailOptions = {
                        from: `"DNIGen" <${getSmtpFromAddress()}>`,
                        to: primaryRecipient,
                        subject: `Declaração de Transporte #${number} - ${recipient.name}`,
                        text: `Olá ${usernameForLog}, uma nova declaração de transporte foi gerada (#${number}).\n\nRITM: ${ritm}\nEmpresa: ${company}\nDestinatário: ${recipient.name}\n\nO PDF está em anexo.`,
                        html: emailHtml,
                        priority: 'high',
                        attachments: attachments
                    };

                    // Passa array no CC apenas quando houver destinatários secundários
                    if (secondaryRecipients && secondaryRecipients.length > 0) {
                        mailOptions.cc = secondaryRecipients;
                    }

                    if (pdfBase64) {
                        console.log('Anexando PDF em Base64...');
                        mailOptions.attachments.push({
                            filename: finalFilename,
                            content: pdfBase64.split('base64,')[1] || pdfBase64,
                            encoding: 'base64'
                        });
                    }

                    const info = await transporter.sendMail(mailOptions);
                    console.log(`Email enviado com sucesso! MessageID: ${info.messageId}`);
                    console.log(`Destinatário principal: ${primaryRecipient}${secondaryRecipients.length > 0 ? ` (com CC para: ${secondaryRecipients.join(', ')})` : ''}`);
                    await createLog(usernameForLog, 'EMAIL_SENT', 'DECLARATION', id, `E-mail DNI Nº ${number} enviado para: ${primaryRecipient}${secondaryRecipients.length > 0 ? ` (CC: ${secondaryRecipients.join(', ')})` : ''}`);
                } else {
                    console.warn(`Aviso: Nenhum destinatário de e-mail encontrado para a declaração Nº ${number} (Autor logado: ${usernameForLog}).`);
                    await createLog(usernameForLog, 'EMAIL_WARN', 'DECLARATION', id, `Nenhum destinatário de e-mail encontrado para a DNI Nº ${number}`);
                }
            } catch (mailErr) {
                console.error('ERRO FATAL NO ENVIO DE E-MAIL:', mailErr);
                console.error('Configuração SMTP usada:', {
                    host: process.env.SMTP_HOST || 'srv-captain--mailserver',
                    port: process.env.SMTP_PORT || '587',
                    user: process.env.SMTP_USER
                });
                await createLog(usernameForLog, 'EMAIL_ERROR', 'DECLARATION', id, `Falha no envio de e-mail da DNI Nº ${number}: ${mailErr.message}`);
            }
        })();
    } catch (err) {
        if (client) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            client.release();
            client = null;
        }
        if (err.code === '23505') {
            console.warn('Duplicate declaration number detected:', number);
            return res.status(409).json({ error: 'duplicate_number', message: 'Número de declaração já existe.' });
        }
        console.warn('Database POST failed, using memory fallback:', err.message);
        // Fallback save
        const fallbackDecl = {
            id, number, date, city, recipient, equipment, sender, carrier, 
            signatureSender, signatureCarrier, requestNumber,
            shipToAddressTo, employeeEmail, deliveryDate, requestType, priority, legalHold
        };
        const idx = inMemoryStore.declarations.findIndex(d => d.id === id);
        if (idx !== -1) {
            inMemoryStore.declarations[idx] = fallbackDecl;
        } else {
            inMemoryStore.declarations.unshift(fallbackDecl);
        }
        res.status(201).json({ success: true, message: 'Saved to memory fallback' });
    }
});

app.delete('/api/declarations/:id', async (req, res) => {
    const { id } = req.params;
    const username = parseUsernameHeader(req.headers['x-username'], 'desconhecido');
    try {
        await pool.query('DELETE FROM declarations WHERE id = $1', [id]);
        await createLog(username, 'DELETE', 'DECLARATION', id, `Excluiu declaração ID ${id}`);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao excluir declaração' });
    }
});

app.get('/api/logs', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100');
        res.json(result.rows);
    } catch (err) {
        console.warn('Database GET logs failed, using memory fallback:', err.message);
        res.json(inMemoryStore.auditLogs);
    }
});

// User Management Routes
app.get('/api/users', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, username, role, email, created_at, receive_dni_emails FROM users ORDER BY username ASC');
        res.json(result.rows);
    } catch (err) {
        console.warn('Database GET users failed, using memory fallback:', err.message);
        res.json(inMemoryStore.users.map(u => ({ id: u.id, username: u.username, role: u.role, email: u.email, created_at: new Date(), receive_dni_emails: u.receive_dni_emails })));
    }
});

app.get('/api/user-role/:username', async (req, res) => {
    try {
        const result = await pool.query('SELECT role FROM users WHERE username = $1', [req.params.username]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Usuário não encontrado' });
        }
        res.json({ role: result.rows[0].role || 'user' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao buscar nível de acesso' });
    }
});

app.post('/api/users', async (req, res) => {
    const { username, role, email, receiveDniEmails } = req.body;
    const adminUsername = parseUsernameHeader(req.headers['x-username'], 'admin');
    try {
        // Create user with a random temp password
        const tempPassword = crypto.randomBytes(16).toString('hex');
        const hashedPassword = await bcrypt.hash(tempPassword, 10);
        
        const result = await pool.query(
            'INSERT INTO users (username, password, role, email, receive_dni_emails) VALUES ($1, $2, $3, $4, $5) RETURNING id',
            [username, hashedPassword, role || 'user', email, receiveDniEmails || false]
        );
        
        const userId = result.rows[0].id;

        // Sync with inMemoryStore
        inMemoryStore.users.push({
            id: userId,
            username,
            password: hashedPassword,
            role: role || 'user',
            email,
            receive_dni_emails: receiveDniEmails || false
        });

        // Generate welcome/reset token
        const token = crypto.randomBytes(32).toString('hex');
        const expiry = new Date(Date.now() + 86400000); // 24 hours for first access
        await pool.query('UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3', [token, expiry, userId]);

        const setupLink = `${req.headers.origin || 'http://localhost:5173'}?token=${token}&view=reset-password`;

        const emailHtml = `
            <div style="font-family: sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background-color: #ffffff; color: #1a202c;">
                <div style="padding: 25px 0; text-align: center; background: #f8fafc;">
                    <img src="cid:logo" alt="DNIGen" style="height: 45px; width: auto; margin-bottom: 10px;">
                    <h2 style="margin: 0; color: #0f172a; font-size: 18px; font-weight: 800;">Bem-vindo</h2>
                </div>
                <div style="padding: 30px; text-align: center;">
                    <p style="font-size: 14px; color: #475569;">Olá <strong>${escapeHtml(username)}</strong>, sua conta foi criada com sucesso.</p>
                    <p style="font-size: 14px; color: #475569;">Clique no botão abaixo para definir sua senha de acesso:</p>
                    <a href="${setupLink}" style="display: inline-block; background-color: #0f172a; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; margin: 20px 0;">Definir Senha</a>
                    <p style="color: #64748b; font-size: 11px;">Este link é válido por 24 horas.</p>
                </div>
            </div>
        `;

        // Resolve logo path
        let logoPath = path.join(__dirname, '../public/LOGOS/LogoPrincipal.png');
        if (process.env.NODE_ENV === 'production') {
            logoPath = path.join(__dirname, '../dist/LOGOS/LogoPrincipal.png');
        }

        const attachments = [];
        if (fs.existsSync(logoPath)) {
            attachments.push({
                filename: 'logo.png',
                path: logoPath,
                cid: 'logo'
            });
        }

        await transporter.sendMail({
            from: `"DNIGen" <${getSmtpFromAddress()}>`,
            to: email,
            subject: 'Bem-vindo ao DNIGen - Defina sua Senha',
            html: emailHtml,
            attachments: attachments
        });

        await createLog(adminUsername, 'CREATE', 'USER', username, `Criou usuário ${username} (${role}) e enviou convite para ${email}`);
        res.status(201).json({ success: true });
    } catch (err) {
        console.warn('Database user creation failed, falling back to memory:', err.message);
        if (inMemoryStore.users.some(u => u.username === username)) {
            return res.status(400).json({ error: 'Usuário já existe' });
        }
        inMemoryStore.users.push({
            id: Date.now(),
            username,
            password: '',
            role: role || 'user',
            email,
            receive_dni_emails: receiveDniEmails || false
        });
        res.status(201).json({ success: true, message: 'Saved to memory fallback' });
    }
});

app.delete('/api/users/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const adminUsername = parseUsernameHeader(req.headers['x-username'], 'admin');
        await pool.query('DELETE FROM users WHERE id = $1', [id]);
        inMemoryStore.users = inMemoryStore.users.filter(u => u.id !== parseInt(id, 10));
        await createLog(adminUsername, 'DELETE', 'USER', id, 'Excluiu um usuário');
        res.json({ success: true });
    } catch (err) {
        console.warn('Database user delete failed, falling back to memory:', err.message);
        inMemoryStore.users = inMemoryStore.users.filter(u => u.id !== parseInt(id, 10));
        res.json({ success: true });
    }
});

app.put('/api/users/:id', async (req, res) => {
    const { id } = req.params;
    const { username, password, role, email, receiveDniEmails } = req.body;
    const adminUsername = parseUsernameHeader(req.headers['x-username'], 'admin');
    try {
        if (password && password.trim() !== '') {
            const hashedPassword = await bcrypt.hash(password, 10);
            await pool.query(
                'UPDATE users SET username = $1, password = $2, role = $3, email = $4, receive_dni_emails = $5 WHERE id = $6',
                [username, hashedPassword, role, email, receiveDniEmails || false, id]
            );
            
            // Sync with inMemoryStore
            const user = inMemoryStore.users.find(u => u.id === parseInt(id, 10));
            if (user) {
                user.username = username;
                user.password = hashedPassword;
                user.role = role;
                user.email = email;
                user.receive_dni_emails = receiveDniEmails || false;
            }
        } else {
            await pool.query(
                'UPDATE users SET username = $1, role = $2, email = $3, receive_dni_emails = $4 WHERE id = $5',
                [username, role, email, receiveDniEmails || false, id]
            );
            
            // Sync with inMemoryStore
            const user = inMemoryStore.users.find(u => u.id === parseInt(id, 10));
            if (user) {
                user.username = username;
                user.role = role;
                user.email = email;
                user.receive_dni_emails = receiveDniEmails || false;
            }
        }
        await createLog(adminUsername, 'UPDATE', 'USER', username, `Editou o usuário ${username}`);
        res.json({ success: true });
    } catch (err) {
        console.warn('Database user edit failed, falling back to memory:', err.message);
        const user = inMemoryStore.users.find(u => u.id === parseInt(id, 10));
        if (user) {
            user.username = username;
            user.role = role;
            user.email = email;
            user.receive_dni_emails = receiveDniEmails || false;
        }
        res.json({ success: true, message: 'Saved to memory fallback' });
    }
});

app.patch('/api/users/:id/toggle-emails', async (req, res) => {
    const { id } = req.params;
    const { receiveDniEmails } = req.body;
    const adminUsername = parseUsernameHeader(req.headers['x-username'], 'admin');
    try {
        await pool.query('UPDATE users SET receive_dni_emails = $1 WHERE id = $2', [receiveDniEmails, id]);
        
        // Sync with inMemoryStore
        const user = inMemoryStore.users.find(u => u.id === parseInt(id, 10));
        if (user) user.receive_dni_emails = receiveDniEmails;

        await createLog(adminUsername, 'UPDATE_PREF', 'USER', id, `Alterou preferência de e-mail de ${id} para ${receiveDniEmails}`);
        res.json({ success: true });
    } catch (err) {
        console.warn('Database toggle failed, using memory fallback:', err.message);
        const user = inMemoryStore.users.find(u => u.id === parseInt(id, 10));
        if (user) user.receive_dni_emails = receiveDniEmails;
        res.json({ success: true });
    }
});

// Serve frontend in production
if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.join(__dirname, '../dist')));
    app.get('*', (req, res) => {
        res.sendFile(path.join(__dirname, '../dist/index.html'));
    });
}

// Password Reset Routes
app.post('/api/forgot-password', async (req, res) => {
    const { email } = req.body;
    try {
        const userResult = await pool.query('SELECT username, id FROM users WHERE email = $1', [email]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ error: 'E-mail não encontrado no sistema.' });
        }

        const user = userResult.rows[0];
        const token = crypto.randomBytes(32).toString('hex');
        const expiry = new Date(Date.now() + 3600000); // 1 hour

        await pool.query('UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3', [token, expiry, user.id]);

        const resetLink = `${req.headers.origin || 'http://localhost:5173'}?token=${token}&view=reset-password`;

        const emailHtml = `
            <div style="font-family: sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background-color: #ffffff; color: #1a202c;">
                <div style="padding: 25px 0; text-align: center; background: #f8fafc;">
                    <img src="cid:logo" alt="DNIGen" style="height: 45px; width: auto; margin-bottom: 10px;">
                    <h2 style="margin: 0; color: #0f172a; font-size: 18px; font-weight: 800;">Redefinição de Senha</h2>
                </div>
                <div style="padding: 30px; text-align: center;">
                    <p style="font-size: 14px; color: #475569;">Olá <strong>${escapeHtml(user.username)}</strong>, você solicitou a redefinição de sua senha.</p>
                    <a href="${resetLink}" style="display: inline-block; background-color: #0f172a; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; margin: 20px 0;">Redefinir Senha</a>
                    <p style="color: #64748b; font-size: 11px;">Este link expira em 1 hora. Se você não solicitou isso, ignore este e-mail.</p>
                </div>
            </div>
        `;

        // Resolve logo path
        let logoPath = path.join(__dirname, '../public/LOGOS/LogoPrincipal.png');
        if (process.env.NODE_ENV === 'production') {
            logoPath = path.join(__dirname, '../dist/LOGOS/LogoPrincipal.png');
        }

        const attachments = [];
        if (fs.existsSync(logoPath)) {
            attachments.push({ filename: 'logo.png', path: logoPath, cid: 'logo' });
        }

        await transporter.sendMail({
            from: `"DNIGen" <${getSmtpFromAddress()}>`,
            to: email,
            subject: 'Redefinição de Senha - DNIGen',
            html: emailHtml,
            attachments: attachments
        });

        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao processar solicitação' });
    }
});

app.post('/api/reset-password', async (req, res) => {
    const { token, newPassword } = req.body;
    try {
        const userResult = await pool.query(
            'SELECT id FROM users WHERE reset_token = $1 AND reset_token_expiry > NOW()',
            [token]
        );

        if (userResult.rows.length === 0) {
            return res.status(400).json({ error: 'Token inválido ou expirado.' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await pool.query(
            'UPDATE users SET password = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2',
            [hashedPassword, userResult.rows[0].id]
        );

        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao redefinir senha' });
    }
});

app.post('/api/users/:id/reset-password-email', authLimiter, async (req, res) => {
    const { id } = req.params;
    const adminUsername = parseUsernameHeader(req.headers['x-username'], 'admin');
    try {
        const userResult = await pool.query('SELECT username, email FROM users WHERE id = $1', [id]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ error: 'Usuário não encontrado.' });
        }

        const user = userResult.rows[0];
        if (!user.email) {
            return res.status(400).json({ error: 'Usuário não possui e-mail cadastrado.' });
        }

        const token = crypto.randomBytes(32).toString('hex');
        const expiry = new Date(Date.now() + 3600000); // 1 hour

        await pool.query('UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3', [token, expiry, id]);

        const resetLink = `${req.headers.origin || 'http://localhost:5173'}?token=${token}&view=reset-password`;

        const emailHtml = `
            <div style="font-family: sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background-color: #ffffff; color: #1a202c;">
                <div style="padding: 25px 0; text-align: center; background: #f8fafc;">
                    <img src="cid:logo" alt="DNIGen" style="height: 45px; width: auto; margin-bottom: 10px;">
                    <h2 style="margin: 0; color: #0f172a; font-size: 18px; font-weight: 800;">Redefinição de Senha</h2>
                </div>
                <div style="padding: 30px; text-align: center;">
                    <p style="font-size: 14px; color: #475569;">Olá <strong>${escapeHtml(user.username)}</strong>, o administrador solicitou a redefinição de sua senha.</p>
                    <a href="${resetLink}" style="display: inline-block; background-color: #0f172a; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; margin: 20px 0;">Redefinir Senha</a>
                    <p style="color: #64748b; font-size: 11px;">Este link expira em 1 hora.</p>
                </div>
            </div>
        `;

        // Resolve logo path
        let logoPath = path.join(__dirname, '../public/LOGOS/LogoPrincipal.png');
        if (process.env.NODE_ENV === 'production') {
            logoPath = path.join(__dirname, '../dist/LOGOS/LogoPrincipal.png');
        }

        const attachments = [];
        if (fs.existsSync(logoPath)) {
            attachments.push({ filename: 'logo.png', path: logoPath, cid: 'logo' });
        }

        await transporter.sendMail({
            from: `"DNIGen" <${getSmtpFromAddress()}>`,
            to: user.email,
            subject: 'Redefinição de Senha - DNIGen',
            html: emailHtml,
            attachments: attachments
        });

        await createLog(adminUsername, 'RESET_PASSWORD', 'USER', id, `Disparou e-mail de redefinição para ${user.username}`);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao processar solicitação' });
    }
});

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});
