const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const User = require('../models/user.model');

// Set webhook URL
router.post('/set', auth, async (req, res) => {
    try {
        const { webhookUrl } = req.body;
        
        if (!webhookUrl) {
            return res.status(400).json({
                success: false,
                message: 'Webhook URL is required'
            });
        }

        const user = await User.findById(req.user.id);
        user.webhookUrl = webhookUrl;
        await user.save();

        res.json({
            success: true,
            message: 'Webhook URL updated successfully',
            webhookUrl
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error updating webhook URL',
            error: error.message
        });
    }
});

// Get webhook settings
router.get('/settings', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        
        res.json({
            success: true,
            webhookUrl: user.webhookUrl
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching webhook settings',
            error: error.message
        });
    }
});

module.exports = router;
