require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/user.model');
const crypto = require('crypto');

const createAdmin = async () => {
    try {
        await mongoose.connect(process.env.MONGODB_URI);
        console.log('Connected to MongoDB');

        // Check if admin already exists
        const existingAdmin = await User.findOne({ username: 'admin' });
        if (existingAdmin) {
            console.log('Admin user already exists');
            process.exit(0);
        }

        // Create admin user
        const adminUser = new User({
            username: 'admin',
            email: 'admin@wa-gateway.com',
            password: 'admin123',  // This will be hashed automatically by the model
            apiKey: crypto.randomBytes(32).toString('hex'),
            isActive: true
        });

        await adminUser.save();
        console.log('Admin user created successfully');
        console.log('Username: admin');
        console.log('Password: admin123');
        console.log('Please change these credentials after first login!');

    } catch (error) {
        console.error('Error creating admin user:', error);
    } finally {
        await mongoose.disconnect();
    }
};

createAdmin();
