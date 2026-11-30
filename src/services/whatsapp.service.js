const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const Message = require('../models/message.model');
const { sendWebhook } = require('./webhook.service');

let client;
let io;

const initializeWhatsApp = async (socketIO) => {
    io = socketIO;
    
    client = new Client({
        authStrategy: new LocalAuth(),
        puppeteer: {
            headless: true,
            args: ['--no-sandbox']
        }
    });

    client.on('qr', async (qr) => {
        try {
            const qrImage = await qrcode.toDataURL(qr);
            io.emit('qr', qrImage);
        } catch (err) {
            console.error('QR Generation Error:', err);
        }
    });

    client.on('ready', () => {
        console.log('WhatsApp client is ready!');
        io.emit('ready', { status: 'ready' });
        sendWebhook('connection', { status: 'connected' });
    });

    client.on('message', async (msg) => {
        try {
            const messageData = {
                from: msg.from,
                to: msg.to,
                body: msg.body,
                timestamp: msg.timestamp,
                type: 'received'
            };

            const savedMessage = await Message.create(messageData);
            io.emit('message', savedMessage);
            sendWebhook('message', messageData);
        } catch (err) {
            console.error('Message handling error:', err);
        }
    });

    client.initialize();
};

const sendMessage = async (to, message) => {
    try {
        const msg = await client.sendMessage(to, message);
        const messageData = {
            from: msg.from,
            to: msg.to,
            body: message,
            timestamp: Date.now(),
            type: 'sent'
        };

        const savedMessage = await Message.create(messageData);
        io.emit('message', savedMessage);
        return savedMessage;
    } catch (err) {
        throw new Error('Failed to send message: ' + err.message);
    }
};

const broadcastMessage = async (numbers, message) => {
    const results = [];
    for (const number of numbers) {
        try {
            const result = await sendMessage(number, message);
            results.push({ number, status: 'success', messageId: result._id });
        } catch (err) {
            results.push({ number, status: 'failed', error: err.message });
        }
    }
    return results;
};

module.exports = {
    initializeWhatsApp,
    sendMessage,
    broadcastMessage
};
