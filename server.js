// server.js
require('dotenv').config(); // Убедитесь, что у вас есть .env файл с JWT_SECRET, S3_KEYS и т.д.

// === Зависимости ===
const fastify = require('fastify')({ logger: true });
const { Server } = require('socket.io');
const { Client } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { S3Client, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

// === Конфигурация ===
const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'your_default_secret_key'; // Обязательно замените!
const BUCKET_NAME = process.env.S3_BUCKET_NAME;

// === Инициализация Базы Данных (PostgreSQL) ===
const db = new Client({
    connectionString: process.env.DATABASE_URL, // URL для Render PostgreSQL
    ssl: { rejectUnauthorized: false } // Может потребоваться для Render
});

// === Инициализация S3 Клиента ===
const s3Client = new S3Client({ 
    region: process.env.AWS_REGION,
    credentials: { 
        accessKeyId: process.env.AWS_ACCESS_KEY_ID, 
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY 
    }
});

// ------------------------------------------------------------------

// === 🔑 Middleware для Аутентификации (Fastify) ===
const authenticate = async (request, reply) => {
    try {
        const token = request.headers.authorization?.split(' ')[1];
        if (!token) {
            reply.code(401).send({ message: "Missing authorization token." });
            return;
        }
        const decoded = jwt.verify(token, JWT_SECRET);
        request.userId = decoded.id;
        request.username = decoded.username;
    } catch (err) {
        reply.code(401).send({ message: "Invalid or expired token." });
    }
};

// ------------------------------------------------------------------

// === ⚡️ Роуты Fastify (HTTP API) ===
fastify.register(async (fastify, options) => {
    
    // ------------------------------------
    // 1. Аутентификация и @ID
    // ------------------------------------

    // Регистрация
    fastify.post('/register', async (request, reply) => {
        const { username, password, email } = request.body;
        if (!username || !username.startsWith('@')) return reply.code(400).send({ message: "Username must start with @" });
        
        const plainUsername = username.substring(1).toLowerCase();
        const hashedPassword = await bcrypt.hash(password, 10);

        try {
            const result = await db.query(
                "INSERT INTO users (username, password_hash, email) VALUES ($1, $2, $3) RETURNING id, username", 
                [plainUsername, hashedPassword, email]
            );

            const user = result.rows[0];
            const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });

            return { token, userId: user.id, username: user.username };
        } catch (error) {
            if (error.code === '23505') return reply.code(409).send({ message: "Username already taken." });
            throw error;
        }
    });

    // Вход (Login)
    fastify.post('/login', async (request, reply) => {
        const { username, password } = request.body;
        const plainUsername = username.startsWith('@') ? username.substring(1).toLowerCase() : username.toLowerCase();

        const result = await db.query("SELECT id, username, password_hash FROM users WHERE username = $1", [plainUsername]);
        const user = result.rows[0];

        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return reply.code(401).send({ message: "Invalid credentials." });
        }

        const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
        return { token, userId: user.id, username: user.username };
    });
    
    // Смена @ID (Требуется аутентификация)
    fastify.put('/profile/username', { preHandler: authenticate }, async (request, reply) => {
        const { newUsername } = request.body;
        if (!newUsername || !newUsername.startsWith('@')) return reply.code(400).send({ message: "New username must start with @" });
        
        const newPlainUsername = newUsername.substring(1).toLowerCase();

        try {
            const result = await db.query("UPDATE users SET username = $1 WHERE id = $2 RETURNING username", [newPlainUsername, request.userId]);
            if (result.rowCount === 0) return reply.code(404).send({ message: "User not found." });
            
            return { message: "Username updated successfully.", newUsername };
        } catch (error) {
            if (error.code === '23505') return reply.code(409).send({ message: "The new username is already taken." });
            throw error;
        }
    });

    // ------------------------------------
    // 2. Файловый API (S3 Upload)
    // ------------------------------------

    // Запуск Multipart Upload (фрагментированная загрузка)
    fastify.post('/files/upload/init', { preHandler: authenticate }, async (request, reply) => {
        const { fileName, fileType } = request.body;
        const key = `uploads/${request.userId}/${Date.now()}_${fileName}`;
        
        const initCommand = new CreateMultipartUploadCommand({
            Bucket: BUCKET_NAME,
            Key: key,
            ContentType: fileType,
        });
        const { UploadId } = await s3Client.send(initCommand);

        return { uploadId: UploadId, fileKey: key };
    });

    // Получение Signed URL для загрузки части
    fastify.post('/files/upload/part', { preHandler: authenticate }, async (request, reply) => {
        const { key, uploadId, partNumber } = request.body;
        
        const uploadPartCommand = new UploadPartCommand({
            Bucket: BUCKET_NAME, Key: key, UploadId: uploadId, PartNumber: partNumber,
        });

        const signedUrl = await getSignedUrl(s3Client, uploadPartCommand, { expiresIn: 60 * 15 });
        return { signedUrl };
    });

    // Завершение загрузки (слияние частей)
    fastify.post('/files/upload/complete', { preHandler: authenticate }, async (request, reply) => {
        const { key, uploadId, parts, chatId, type } = request.body; // Добавлены поля для сохранения в БД
        
        const completeCommand = new CompleteMultipartUploadCommand({
            Bucket: BUCKET_NAME,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts }
        });

        await s3Client.send(completeCommand);
        
        const fileUrl = `https://${BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;

        // Сохранение ссылки на файл в БД сообщений
        await db.query(
            "INSERT INTO messages (sender_id, chat_id, text, file_url, type) VALUES ($1, $2, $3, $4, $5)",
            [request.userId, chatId, fileUrl, fileUrl, type || 'file'] // text и file_url могут быть одинаковыми для простоты
        );

        return { message: "File uploaded successfully.", url: fileUrl };
    });
});

// ------------------------------------------------------------------

// === 🚀 Основная Функция Запуска Сервера ===
const startServer = async () => {
    try {
        // Подключение к базе данных
        await db.connect();
        fastify.log.info('PostgreSQL connected successfully.');
        
        // Запуск Fastify HTTP сервера
        await fastify.listen({ port: PORT, host: '0.0.0.0' });

        // Инициализация Socket.IO
        const io = new Server(fastify.server, {
            cors: {
                origin: process.env.FRONTEND_URL, // Ваш URL фронтенда на Render
                methods: ["GET", "POST"]
            }
        });

        // Middleware для Аутентификации WebSockets
        io.use((socket, next) => {
            const token = socket.handshake.auth.token;
            if (!token) return next(new Error("Authentication error: Token missing"));
            
            try {
                const decoded = jwt.verify(token, JWT_SECRET);
                socket.userId = decoded.id;
                socket.username = decoded.username;
                next();
            } catch (err) {
                return next(new Error("Authentication error: Invalid token"));
            }
        });

        // Обработка WebSockets
        io.on('connection', (socket) => {
            fastify.log.info(`User connected via WS: ${socket.username}`);

            // Пользователь сразу подключается к своему приватному room и публичному чату
            socket.join(`user_${socket.userId}`);
            socket.join('public_chat_room');

            socket.on('send_message', async ({ chatId, text }) => {
                const message = {
                    senderId: socket.userId,
                    chatId: chatId || 'public_chat_room', // По умолчанию публичный чат
                    text: text,
                    timestamp: new Date().toISOString()
                };

                try {
                    // Сохранение текстового сообщения в БД
                    await db.query(
                        "INSERT INTO messages (sender_id, chat_id, text) VALUES ($1, $2, $3)",
                        [message.senderId, message.chatId, message.text]
                    );

                    // Рассылка всем в комнате
                    io.to(message.chatId).emit('receive_message', message);
                } catch (error) {
                    fastify.log.error('Error saving or sending message:', error);
                    // Отправка ошибки только отправителю
                    socket.emit('message_error', { chatId, error: 'Failed to send message.' });
                }
            });

            socket.on('disconnect', () => {
                fastify.log.info(`User disconnected via WS: ${socket.username}`);
            });
        });

        fastify.log.info(`Server listening on port ${PORT}`);

    } catch (err) {
        fastify.log.error('FATAL SERVER ERROR:', err);
        process.exit(1);
    }
};

startServer();
