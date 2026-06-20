const express = require('express');
const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
require('dotenv').config();
const http = require('http' );
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app );
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, '..', 'back', 'db.json');

// 1. Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// 2. Parse JSON body
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// 3. Input Sanitization for XSS
function sanitizeInput(val) {
  if (typeof val === 'string') {
    return val.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  } else if (Array.isArray(val)) {
    return val.map(sanitizeInput);
  } else if (val !== null && typeof val === 'object') {
    const sanitized = {};
    for (const key in val) {
      if (Object.prototype.hasOwnProperty.call(val, key)) {
        sanitized[key] = sanitizeInput(val[key]);
      }
    }
    return sanitized;
  }
  return val;
}

app.use((req, res, next) => {
  if (req.body) {
    req.body = sanitizeInput(req.body);
  }
  next();
});

// 4. Rate Limiter for API endpoints (300 requests per minute per IP)
const rateLimits = {};
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  
  const ip = req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
  const now = Date.now();

  if (!rateLimits[ip]) {
    rateLimits[ip] = { count: 1, resetTime: now + 60000 };
  } else {
    if (now > rateLimits[ip].resetTime) {
      rateLimits[ip].count = 1;
      rateLimits[ip].resetTime = now + 60000;
    } else {
      rateLimits[ip].count++;
    }
  }

  if (rateLimits[ip].count > 300) {
    return res.status(429).json({
      success: false,
      message: "لقد تجاوزت الحد المسموح به من الطلبات. يرجى المحاولة لاحقاً."
    });
  }
  next();
});

// Forgot Password Rate Limiter (5 requests per hour per IP)
const forgotPasswordLimits = {};
function forgotPasswordRateLimiter(req, res, next) {
  const ip = req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
  const now = Date.now();

  if (!forgotPasswordLimits[ip]) {
    forgotPasswordLimits[ip] = { count: 1, resetTime: now + 3600000 };
  } else {
    if (now > forgotPasswordLimits[ip].resetTime) {
      forgotPasswordLimits[ip].count = 1;
      forgotPasswordLimits[ip].resetTime = now + 3600000;
    } else {
      forgotPasswordLimits[ip].count++;
    }
  }

  if (forgotPasswordLimits[ip].count > 5) {
    return res.status(429).json({
      success: false,
      message: "لقد قمت بمحاولات كثيرة لاستعادة كلمة المرور. يرجى المحاولة بعد ساعة."
    });
  }
  next();
}

// 5. Serve static files
app.use(express.static(path.join(__dirname, '..', 'front')));

// Initialize local JSON database with Cache / MongoDB Atlas
const defaultDb = {
  priests: [],
  servants: [],
  waznat: [],
  priestServices: [], // يتم تخزين الأسر هنا، وسنضيف حقل serviceDay لكل كائن داخل هذه المصفوفة.
  deadlines: {},
  chat_messages: [],
  _versions: {
    priests: 1,
    servants: 1,
    waznat: 1,
    priestServices: 1,
    deadlines: 1,
    chat_messages: 1
  }
};

let dbMemory = defaultDb;
const MONGODB_URI = process.env.MONGODB_URI;
const DB_NAME = 'ghedma_db';
const COLLECTION_NAME = 'system_store';
const SNAPSHOT_COLLECTION = 'visitation_snapshots'; // إضافة مجموعة تخزين اللقطات التاريخية.
let mongoClient = null;
let mongoDb = null;
let useMongo = !!MONGODB_URI;
let lastFetchTime = 0;
// تغيير من 1000 إلى 5000 (خمس ثوانٍ) لتقليل الضغط وتسريع التحميل
const CACHE_TTL = 5000; 


async function initDb() {
  if (MONGODB_URI) {
    try {
      console.log("🔄 Connecting to MongoDB Atlas...");
      mongoClient = new MongoClient(MONGODB_URI, {
        connectTimeoutMS: 5000,
        socketTimeoutMS: 5000
      });
      await mongoClient.connect();
      mongoDb = mongoClient.db(DB_NAME);
      useMongo = true;
    console.log("🔌 Connected successfully to MongoDB Atlas!");
runAutoArchiving(); // تشغيل فحص الأرشفة عند بدء الاتصال بقاعدة البيانات.
    } catch (e) {
      console.error("❌ Failed to connect to MongoDB. Falling back to local db.json.", e);
      useMongo = false;
      loadLocalDb();
    }
  } else {
    console.log("ℹ️ No MONGODB_URI found in environment. Using local db.json.");
    useMongo = false;
    loadLocalDb();
  }
}

function loadLocalDb() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      try {
        fs.writeFileSync(DB_FILE, JSON.stringify(defaultDb, null, 2), 'utf8');
      } catch (writeErr) {
        console.error("⚠️ Failed to initialize local db.json file (Read-only filesystem?):", writeErr);
      }
      dbMemory = defaultDb;
    } else {
      const data = fs.readFileSync(DB_FILE, 'utf8');
      dbMemory = JSON.parse(data);
      if (!dbMemory._versions) {
        dbMemory._versions = {
          priests: 1,
          servants: 1,
          waznat: 1,
          priestServices: 1,
          deadlines: 1,
          chat_messages: 1
        };
      }
    }
    console.log("📦 Loaded database from local db.json file.");
  } catch (e) {
    console.error("Error reading JSON database:", e);
    dbMemory = defaultDb;
  }
}

// Ensure database connection and fresh data before handling API requests
async function ensureDb(req, res, next) {
  if (useMongo) {
    try {
      if (!mongoClient || !mongoDb) {
        await initDb();
      }
      const now = Date.now();
      if (!dbMemory || (now - lastFetchTime > CACHE_TTL)) {
        const doc = await mongoDb.collection(COLLECTION_NAME).findOne({ _id: 'state' });
        if (doc) {
          dbMemory = doc.data;
          if (!dbMemory._versions) {
            dbMemory._versions = {
              priests: 1,
              servants: 1,
              waznat: 1,
              priestServices: 1,
              deadlines: 1,
              chat_messages: 1
            };
          }
          lastFetchTime = now;
        } else {
          // Initialize state if not found
          await mongoDb.collection(COLLECTION_NAME).insertOne({ _id: 'state', data: defaultDb });
          dbMemory = defaultDb;
          lastFetchTime = now;
        }
      }
    } catch (e) {
      console.error("❌ MongoDB connection or fetch failed in middleware:", e);
      loadLocalDb();
    }
  } else {
    if (!dbMemory || dbMemory === defaultDb) {
      loadLocalDb();
    }
  }
  next();
}

// Apply the middleware to all API routes
app.use('/api', ensureDb);

function readDb() {
  return dbMemory;
}

async function writeDb(data, changedKey) {
if (!data._versions) {
data._versions = {
priests: 1,
servants: 1,
waznat: 1,
priestServices: 1,deadlines: 1,
chat_messages: 1
};
}
if (changedKey) {
data._versions[changedKey] = (data._versions[changedKey] || 0) + 1;
}
dbMemory = data;
lastFetchTime = Date.now();
if (useMongo && mongoDb) {
try {
await mongoDb.collection(COLLECTION_NAME).updateOne(
{ _id: 'state' },
{ $set: { data: dbMemory } },
{ upsert: true }
);
} catch (err) {
console.error("❌ Error writing to MongoDB:", err);
}
} else {
try {
fs.writeFileSync(DB_FILE, JSON.stringify(dbMemory, null, 2), 'utf8');
} catch (err) {
console.error("❌ Error writing JSON database locally:", err);
}
}
if (changedKey) {
  io.emit('data-changed', { versions: data._versions, changedKey });
}

}

// Flush DB Synchronously on shutdown
async function flushDbSync() {
  try {
    if (useMongo && mongoDb && mongoClient) {
      await mongoDb.collection(COLLECTION_NAME).updateOne(
        { _id: 'state' },
        { $set: { data: dbMemory } },
        { upsert: true }
      );
      await mongoClient.close();
      console.log("💾 Database successfully flushed to MongoDB Atlas and connection closed.");
    } else {
      fs.writeFileSync(DB_FILE, JSON.stringify(dbMemory, null, 2), 'utf8');
      console.log("💾 Database successfully flushed to local disk on shutdown.");
    }
  } catch (e) {
    console.error("Error flushing DB on shutdown:", e);
  }
}

if (!process.env.VERCEL) {
  process.on('SIGTERM', async () => {
    await flushDbSync();
    process.exit(0);
  });
  process.on('SIGINT', async () => {
    await flushDbSync();
    process.exit(0);
  });
}

// APIs
app.get('/api/sync', (req, res) => {
  const db = readDb();
  res.json({ ...db, isFallback: !useMongo });
});

app.get('/api/sync/versions', (req, res) => {
  const db = readDb();
  if (!db._versions) {
    db._versions = {
      priests: 1,
      servants: 1,
      waznat: 1,
      priestServices: 1,
      deadlines: 1,
      chat_messages: 1
    };
  }
  res.json({ ...db._versions, isFallback: !useMongo });
});

app.get('/api/sync/key/:key', (req, res) => {
  const { key } = req.params;
  const db = readDb();
  if (key in db) {
    res.json({ [key]: db[key], isFallback: !useMongo });
  } else {
    res.status(404).json({ success: false, message: `Key ${key} not found` });
  }
});

app.post('/api/sync', async (req, res) => {
  const { key, data } = req.body;
  if (!key) {
    return res.status(400).json({ success: false, message: "Missing database key" });
  }
  const db = readDb();
  db[key] = data;
  await writeDb(db, key);
  res.json({ success: true, versions: db._versions });
});

app.post('/api/sync/delta', async (req, res) => {
  const { key, prev, next } = req.body;
  if (!key) {
    return res.status(400).json({ success: false, message: "Missing database key" });
  }

  const db = readDb();
  const serverVal = db[key] || (key === 'deadlines' ? {} : []);

  let merged;
  if (key === 'deadlines') {
    merged = { ...serverVal };
    // Any key modified/added by client
    Object.keys(next).forEach(k => {
      if (JSON.stringify(next[k]) !== JSON.stringify(prev[k])) {
        merged[k] = next[k];
      }
    });
    // Any key deleted by client
    Object.keys(prev).forEach(k => {
      if (!(k in next)) {
        delete merged[k];
      }
    });
  } else {
    // Array keys: priests, servants, waznat, priestServices, chat_messages
    const idKey = (key === 'servants' || key === 'priests') ? 'username' : 'id';

    const prevMap = new Map((prev || []).map(x => [x[idKey], x]));
    const nextMap = new Map((next || []).map(x => [x[idKey], x]));
    const serverMap = new Map((serverVal || []).map(x => [x[idKey], x]));

    const mergedList = [];

    // 1. Process items in client's next state
    (next || []).forEach(item => {
      const id = item[idKey];
      const prevItem = prevMap.get(id);
      const serverItem = serverMap.get(id);

      if (!prevItem) {
        // Added by client
        mergedList.push(item);
      } else {
        // Existed in prev
        if (JSON.stringify(item) !== JSON.stringify(prevItem)) {
          // Modified by client
          mergedList.push(item);
        } else {
          // Unchanged by client: keep server version (which might have updates from others)
          mergedList.push(serverItem || item);
        }
      }
    });

    // 2. Process items in server that were NOT in client's next or prev (added by others)
    (serverVal || []).forEach(serverItem => {
      const id = serverItem[idKey];
      if (!nextMap.has(id) && !prevMap.has(id)) {
        mergedList.push(serverItem);
      }
    });

    if (key === 'chat_messages') {
      mergedList.sort((a, b) => a.id - b.id);
    }

    merged = mergedList;
  }

  db[key] = merged;
  await writeDb(db, key);
  res.json({ success: true, merged, versions: db._versions, isFallback: !useMongo });
});

app.get('/api/sync/messages', (req, res) => {
  const db = readDb();
  res.json({ chat_messages: db.chat_messages || [] });
});

// Forgot Password API using Nodemailer
app.post('/api/priests/forgot-password', forgotPasswordRateLimiter, async (req, res) => {
  const { username, email } = req.body;
  if (!username || !email) {
    return res.status(400).json({ success: false, message: "الرجاء إدخال اسم المستخدم والبريد الإلكتروني!" });
  }

  const db = readDb();
  const priests = db.priests || [];
  const foundPriest = priests.find(p => p.username.trim().toLowerCase() === username.trim().toLowerCase() && p.email.trim().toLowerCase() === email.trim().toLowerCase());

  if (!foundPriest) {
    return res.status(404).json({ success: false, message: "اسم المستخدم أو البريد الإلكتروني غير متطابق!" });
  }

  const emailPass = process.env.EMAIL_PASS || '';
  const emailUser = process.env.EMAIL_USER || 'stmakariosonair@gmail.com';

  if (!emailPass || emailPass === 'your_gmail_app_password_here') {
    return res.json({ 
      success: true, 
      fallbackMode: true,
      password: foundPriest.password,
      message: `لم يتم تكوين إعدادات البريد الإلكتروني في ملف .env على السيرفر.\nكلمة مرور قدسكم هي: ${foundPriest.password}` 
    });
  }

  // Create transporter
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: emailUser,
      pass: emailPass
    }
  });

  // Prepare beautifully styled HTML template matching the dark theme of the login page
  const htmlContent = `
  <div style="direction: rtl; text-align: right; background-color: #060e22; padding: 40px 30px; font-family: 'Cairo', Tahoma, Arial, sans-serif; border-radius: 16px; max-width: 550px; margin: 0 auto; border: 2px solid #c9a84c; box-shadow: 0 10px 25px rgba(0, 0, 0, 0.4);">
      <div style="text-align: center; margin-bottom: 30px;">
          <!-- Attached Church Logo -->
          <div style="display: inline-block; width: 90px; height: 90px; border-radius: 50%; border: 3px solid #c9a84c; background-color: #162654; padding: 8px;">
              <img src="cid:logo" alt="شعار الكنيسة" style="width: 100%; height: 100%; object-fit: contain;">
          </div>
          <h1 style="color: #f0d080; font-size: 24px; margin-top: 15px; font-weight: bold; margin-bottom: 5px;">استعادة كلمة المرور</h1>
          <p style="color: rgba(201, 168, 76, 0.6); font-size: 14px; margin: 0;">كنيسة الأنبا مكاريوس</p>
      </div>
      
      <div style="background-color: rgba(255, 255, 255, 0.04); border: 1px solid rgba(201, 168, 76, 0.22); border-radius: 12px; padding: 25px; margin-bottom: 25px; box-shadow: inset 0 2px 4px rgba(0,0,0,0.2);">
          <p style="font-size: 18px; color: #f0d080; font-weight: bold; margin-top: 0; margin-bottom: 20px; text-align: center; border-bottom: 1px solid rgba(201, 168, 76, 0.2); padding-bottom: 10px;">سلام ونعمة يا ابونا❤️</p>
          <p style="color: #f7f2e8; font-size: 15px; margin-bottom: 20px; line-height: 1.6; text-align: center;">
              ده الباسورد بتاع قدسك:
          </p>
          
          <div style="background-color: #162654; padding: 18px; border-radius: 8px; border-right: 5px solid #c9a84c; text-align: center; margin: 20px 0;">
              <strong style="font-size: 28px; color: #fdf6e3; letter-spacing: 1px; font-family: monospace;">${foundPriest.password}</strong>
          </div>
          
          <p style="color: rgba(201, 168, 76, 0.6); font-size: 13px; text-align: center; margin-top: 20px; font-style: italic;">
              «اذْهَبِ انْظُرْ سَلاَمَةَ إِخْوَتِكَ وَسَلاَمَةَ الْغَنَمِ وَرُدَّ لِي خَبَرًا»<br>(تك 14:37)
          </p>
      </div>
      
      <hr style="border: 0; border-top: 1px solid rgba(201, 168, 76, 0.22); margin: 25px 0;">
      
      <div style="text-align: center; color: rgba(201, 168, 76, 0.6); font-size: 12px;">
          جميع الحقوق محفوظة &copy; أسرة الأنبا مكاريوس ON AIR
      </div>
  </div>
  `;

  const mailOptions = {
    from: `"أسرة الأنبا مكاريوس" <${emailUser}>`,
    to: email,
    subject: 'سلام ونعمة يا ابونا - استعادة كلمة المرور',
    html: htmlContent,
    attachments: []
  };

  // Embed logo image inline if exists in parent folder
  const logoPath = path.join(__dirname, '..', 'front', 'logo-removebg-preview.png');
  if (fs.existsSync(logoPath)) {
    mailOptions.attachments.push({
      filename: 'logo-removebg-preview.png',
      path: logoPath,
      cid: 'logo'
    });
  }

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log("==========================================");
    console.log("📧 Recovery Email Sent Successfully!");
    console.log("Recipient:", email);
    console.log("SMTP Response:", info.response);
    console.log("Message ID:", info.messageId);
    console.log("==========================================");
    res.json({ success: true });
  } catch (error) {
    console.error("==========================================");
    console.error("❌ Error sending recovery email:", error);
    console.error("==========================================");
    res.json({ 
      success: true, 
      fallbackMode: true,
      password: foundPriest.password,
      message: `فشل إرسال البريد الإلكتروني. كلمة مرور قدسكم هي: ${foundPriest.password}` 
    });
  }
});

app.get('/api/reports/archived', async (req, res) => {
    if (!useMongo || !mongoDb) return res.status(503).json({ success: false, message: "MongoDB not connected" });
    
    const { serviceId, type, year, month } = req.query;
    let query = { serviceId };

    const now = new Date();
    if (type === 'weekly') {
        const lastWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        query.archivedAt = { $gte: lastWeek };
    } else if (type === 'monthly') {
        const targetMonth = month ? parseInt(month) - 1 : now.getMonth();
        const targetYear = year ? parseInt(year) : now.getFullYear();
        const startOfMonth = new Date(targetYear, targetMonth, 1);
        const endOfMonth = new Date(targetYear, targetMonth + 1, 0);
        query.archivedAt = { $gte: startOfMonth, $lte: endOfMonth };
    } else if (type === 'yearly') {
        const targetYear = year ? parseInt(year) : now.getFullYear();
        const startOfYear = new Date(targetYear, 0, 1);
        const endOfYear = new Date(targetYear, 11, 31, 23, 59, 59);
        query.archivedAt = { $gte: startOfYear, $lte: endOfYear };
    }

    try {
        const reports = await mongoDb.collection(SNAPSHOT_COLLECTION).find(query).sort({ archivedAt: -1 }).toArray();
        res.json({ success: true, reports });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});




async function runAutoArchiving() {
    if (!useMongo || !mongoDb) return;
    const db = readDb();
    const todayName = new Date().toLocaleDateString('en-US', { weekday: 'long' });
    
    for (const priestRecord of db.priestServices || []) {
        for (const osra of priestRecord.osras || []) {
            if (osra.serviceDay === todayName) {
                const snapshot = {
                    serviceId: `${priestRecord.priestUser}_${osra.name}`,
                    weekStartDate: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
                    weekEndDate: new Date().toISOString().split('T')[0],
                    dataSnapshot: db.waznat.filter(w => w.osra === osra.name),
                    archivedAt: new Date()
                };
                await mongoDb.collection(SNAPSHOT_COLLECTION).insertOne(snapshot);
            }
        }
    }
}
// فحص الأرشفة يومياً
setInterval(runAutoArchiving, 24 * 60 * 60 * 1000);

module.exports = app;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
