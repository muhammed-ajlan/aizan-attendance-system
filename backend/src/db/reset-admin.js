require('dotenv').config();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const db = require('./init');

const email = (process.env.BOOTSTRAP_ADMIN_EMAIL || 'admin@example.com').toLowerCase();
const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || 'ChangeMe123!';
const hash = bcrypt.hashSync(password, 12);

const existing = db.prepare('SELECT id FROM admin_users WHERE role = ?').get('super_admin')
  || db.prepare('SELECT id FROM admin_users LIMIT 1').get();

if (existing) {
  db.prepare('UPDATE admin_users SET email = ?, password_hash = ? WHERE id = ?').run(email, hash, existing.id);
  console.log(`[reset-admin] Successfully updated admin account: ${email}`);
} else {
  db.prepare(`
    INSERT INTO admin_users (id, email, password_hash, name, role)
    VALUES (?, ?, ?, ?, 'super_admin')
  `).run(uuidv4(), email, hash, 'Administrator');
  console.log(`[reset-admin] Successfully created admin account: ${email}`);
}
