require('dotenv').config();
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('./init');

function seed() {
  let store = db.prepare('SELECT * FROM stores LIMIT 1').get();
  if (!store) {
    const storeId = uuidv4();
    db.prepare('INSERT INTO stores (id, name, address, timezone) VALUES (?, ?, ?, ?)')
      .run(storeId, 'Aizan Chocolate Factory & Cafe', 'Central Cafe & Factory', 'Asia/Kolkata');
    store = db.prepare('SELECT * FROM stores WHERE id = ?').get(storeId);
    console.log(`[seed] Created store: ${store.name} (${store.id})`);
  } else {
    console.log(`[seed] Store already exists: ${store.name} (${store.id})`);
  }

  const existingKiosk = db.prepare('SELECT * FROM kiosks WHERE store_id = ?').get(store.id);
  if (!existingKiosk) {
    const kioskId = uuidv4();
    const apiKey = crypto.randomBytes(24).toString('base64url');
    db.prepare(`
      INSERT INTO kiosks (id, kiosk_code, name, store_id, api_key_hash, status)
      VALUES (?, ?, ?, ?, ?, 'active')
    `).run(kioskId, 'KIOSK-01', 'Front Entrance Kiosk', store.id, bcrypt.hashSync(apiKey, 12));

    console.log('\n=== DEMO KIOSK CREDENTIALS (save these, shown once) ===');
    console.log(`Kiosk ID:  ${kioskId}`);
    console.log(`API Key:   ${apiKey}`);
    console.log('Enter these into frontend/kiosk/index.html on first load (it will');
    console.log('prompt for them and store them in localStorage on that device).');
    console.log('=========================================================\n');
  } else {
    console.log(`[seed] Kiosk already exists for store: ${existingKiosk.name}`);
  }

  console.log('[seed] Done.');
}

seed();
