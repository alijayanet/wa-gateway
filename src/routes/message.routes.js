const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const auth = require('../middleware/auth');
const { sendMessage, broadcastMessage } = require('../services/whatsapp.service');
const Message = require('../models/message.model');

// Send single message
router.post('/send', [
    auth,
    body('to').notEmpty(),
    body('message').notEmpty()
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const { to, message } = req.body;
        const result = await sendMessage(to, message);
        
        res.json({
            success: true,
            message: 'Message sent successfully',
            data: result
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to send message',
            error: error.message
        });
    }
});

// Broadcast message
router.post('/broadcast', [
    auth,
    body('numbers').isArray(),
    body('message').notEmpty()
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const { numbers, message } = req.body;
        const results = await broadcastMessage(numbers, message);
        
        res.json({
            success: true,
            message: 'Broadcast completed',
            results
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to broadcast message',
            error: error.message
        });
    }
});

// Get message history
router.get('/history', auth, async (req, res) => {
    try {
        const { page = 1, limit = 20 } = req.query;
        const messages = await Message.find({ userId: req.user.id })
            .sort({ createdAt: -1 })
            .limit(limit * 1)
            .skip((page - 1) * limit)
            .exec();

        const count = await Message.countDocuments({ userId: req.user.id });

        res.json({
            success: true,
            data: messages,
            totalPages: Math.ceil(count / limit),
            currentPage: page
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching message history',
            error: error.message
        });
    }
});

// Root URL
router.get('/', (req, res) => {
    res.send('Welcome to the API!');
});

// New route to handle root URL
router.get('/', (req, res) => {
    res.send('Welcome to the API!');
});

module.exports = router;
