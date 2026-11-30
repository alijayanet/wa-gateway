const jwt = require('jsonwebtoken');
const User = require('../models/user.model');

module.exports = async (req, res, next) => {
    try {
        // Check for token in headers
        const token = req.headers.authorization?.split(' ')[1] || req.headers['x-api-key'];
        
        if (!token) {
            return res.status(401).json({ message: 'Authentication required' });
        }

        // Check if it's an API key
        if (token.length === 64) { // Assuming API key is 64 characters long
            const user = await User.findOne({ apiKey: token });
            if (!user) {
                return res.status(401).json({ message: 'Invalid API key' });
            }
            req.user = { id: user._id };
            return next();
        }

        // Verify JWT token
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        req.user = { id: decoded.userId };
        next();
    } catch (error) {
        res.status(401).json({ message: 'Authentication failed', error: error.message });
    }
};
