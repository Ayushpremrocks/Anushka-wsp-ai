require('dotenv').config();
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers, downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal'); 

// Import DB and Brain
const { connectDB } = require('./db');
const { generateAnushkaResponse } = require('./ai');

// Initialize DB
connectDB();

// --- THE OLD WORKING HELPERS ---
function getMessageInfo(message) {
    if (!message) return { text: '', mentions: [], contextInfo: null };
    let content = message;
    while (
        content.ephemeralMessage || 
        content.viewOnceMessage || 
        content.viewOnceMessageV2 || 
        content.viewOnceMessageV2Extension || 
        content.documentWithCaptionMessage
    ) {
        content = content.ephemeralMessage?.message 
            || content.viewOnceMessage?.message 
            || content.viewOnceMessageV2?.message 
            || content.viewOnceMessageV2Extension?.message
            || content.documentWithCaptionMessage?.message
            || content;
    }
    const text = content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption || content.videoMessage?.caption || '';
    const mentions = content.extendedTextMessage?.contextInfo?.mentionedJid || [];
    const contextInfo = content.extendedTextMessage?.contextInfo || null;
    return { text, mentions, contextInfo };
}

async function safeSendMessage(sock, jid, content, options = {}, retries = 3) {
    for (let i = 0; i < retries; i++) {
        try {
            await sock.sendMessage(jid, content, options);
            return;
        } catch (err) {
            console.error(`❌ [Send Attempt ${i + 1} Failed]:`, err.message);
            if (i < retries - 1) {
                await new Promise(res => setTimeout(res, 2000));
            } else {
                console.error('❌ Final failure to send message.');
            }
        }
    }
}
// --------------------------------------------------------

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`🌐 Connecting using WA Web v${version.join('.')} (isLatest: ${isLatest})`);

    const sock = makeWASocket({
        version, 
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Desktop'), 
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr) qrcode.generate(qr, { small: true });

        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                console.log('🔄 Reconnecting...');
                connectToWhatsApp();
            } else {
                console.log('❌ Logged out intentionally.');
            }
        } else if (connection === 'open') {
            console.log('✅ Anushka is ONLINE and ready to chat!');
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify') return;
        const msg = m.messages[0];
        if (!msg.message || msg.key.fromMe) return;

        try { await sock.readMessages([msg.key]); } catch (e) { }

        const { text, mentions, contextInfo } = getMessageInfo(msg.message);
        const groupJid = msg.key.remoteJid;
        const isGroup = groupJid.endsWith('@g.us');
        const senderId = isGroup ? (msg.key.participant || groupJid) : groupJid;

        // --- YOUR EXACT OLD GROUP DETECTION LOGIC ---
        const botPhone = (sock.user?.id || state.creds?.me?.id)?.split('@')[0]?.split(':')[0];
        const botLid   = (sock.user?.lid || state.creds?.me?.lid)?.split('@')[0]?.split(':')[0];

        if (!botPhone) return;

        const isBotMentionedOfficially = mentions.some(jid => {
            const jidNumber = jid.split('@')[0].split(':')[0];
            return jidNumber === botPhone || (botLid && jidNumber === botLid);
        });

        const phoneRegex = new RegExp(`@\\s*${botPhone}`, 'i');
        const lidRegex = botLid ? new RegExp(`@\\s*${botLid}`, 'i') : /(?!)/;
        const nicknameRegex = /@\s*(anushka|anu|bot|anushka\s*bot)/i;

        const isPhoneTextMentioned = phoneRegex.test(text);
        const isLidTextMentioned = botLid ? lidRegex.test(text) : false;
        const isNicknameMentioned = nicknameRegex.test(text);

        const repliedToJid = contextInfo?.participant;
        let isReplyingToBot = false;
        if (repliedToJid) {
            const repliedToNumber = repliedToJid.split('@')[0].split(':')[0];
            isReplyingToBot = (repliedToNumber === botPhone || (botLid && repliedToNumber === botLid));
        }

        let prompt = '';
        let shouldRespond = false;

        if (isGroup) {
            if (isBotMentionedOfficially || isPhoneTextMentioned || isLidTextMentioned || isNicknameMentioned || isReplyingToBot) {
                shouldRespond = true;
                prompt = text
                    .replace(new RegExp(`@${botPhone}\\b`, 'g'), '')
                    .replace(botLid ? new RegExp(`@${botLid}\\b`, 'g') : /(?!)/g, '')
                    .replace(/@\s*(anushka|anu|bot|anushka\s*bot)/gi, '')
                    .replace(/^@[^\s]+\s*/, '') 
                    .trim();
            }
        } else {
            prompt = text.trim();
            shouldRespond = true;
        }

        if (!shouldRespond) return;
        // --------------------------------------------

        // Handle Media Download for Gemini Vision
        let imageBuffer = null;
        let mimeType = null;
        if (msg.message?.imageMessage || msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage) {
            try {
                imageBuffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                mimeType = msg.message?.imageMessage?.mimetype || msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage?.mimetype || 'image/jpeg';
            } catch (err) {
                console.error("❌ Failed to download image:", err);
            }
        }

        if (!prompt && !imageBuffer) {
            await safeSendMessage(sock, groupJid, { text: 'yeah? 👀' }, { quoted: msg });
            return;
        }

        console.log(`\n🔥 Incoming from ${senderId.split('@')[0]} (Group: ${isGroup}): "${prompt || '[Sent an Image]'}"`);

        try {
            // PASS CONTROL TO THE BRAIN (ai.js)
            // Destructuring responseText, affinity, and the optional imageUrl
            const { responseText, affinity, imageUrl } = await generateAnushkaResponse(senderId, prompt, imageBuffer, mimeType);

            // SEND THE RESPONSE
            const typingDelay = Math.floor(Math.random() * 1500) + 1500;
            setTimeout(async () => {
                if (imageUrl) {
                    // Send an image message attachment with Anushka's response as the text caption
                    await sock.sendMessage(groupJid, { 
                        image: { url: imageUrl }, 
                        caption: responseText 
                    }, { quoted: msg });
                    console.log(`✅ Sent Image + Caption (Affinity: ${affinity}/10)`);
                } else {
                    // Send standard text message if no image generation was triggered
                    await safeSendMessage(sock, groupJid, { text: responseText }, { quoted: msg });
                    console.log(`✅ Sent (Affinity: ${affinity}/10): "${responseText}"`);
                }
            }, typingDelay);

        } catch (error) {
            console.error('❌ Pipeline Error:', error);
            await safeSendMessage(sock, groupJid, { text: 'ugh my brain is fried... give me a min.' }, { quoted: msg });
        }
    });
}

connectToWhatsApp();