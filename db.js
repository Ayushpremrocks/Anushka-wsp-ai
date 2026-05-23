// db.js
const mongoose = require('mongoose');
const { Redis } = require('@upstash/redis');

// 1. Connect to MongoDB Atlas
const connectDB = async () => {
    try {
        await mongoose.connect(process.env.MONGODB_URI);
        console.log('✅ Connected to MongoDB Atlas');
    } catch (err) {
        console.error('❌ MongoDB Connection Error:', err);
    }
};

// 2. Setup Upstash Redis Client
const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

// 3. Upgraded User Schema (1-10 Affinity Scale)
const userSchema = new mongoose.Schema({
    senderId: { type: String, unique: true, required: true },
    affinity: { type: Number, default: 5 }, // 5 is perfectly neutral
    interactionCount: { type: Number, default: 0 }
});

const User = mongoose.model('User', userSchema);

module.exports = { connectDB, redis, User };