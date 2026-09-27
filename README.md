# Retail Employee Face Recognition Attendance System

A working reference implementation of the architecture spec: an employee
kiosk that recognizes faces **locally in the browser**, and a cloud
backend + admin panel that store attendance, employee, and audit data.

```
frontend/kiosk/index.html   -> Employee kiosk (runs on a tablet/PC at the store)
frontend/admin/index.html   -> Admin panel (runs anywhere, for managers)
backend/                    -> Node.js/Express API + SQLite database
```

No build step. No framework toolchain. The two frontend pages are plain
HTML/JS files that load face-api.js from a public CDN and talk to the
backend over its REST API.

## 1. How it works

- The **kiosk** downloads each enrolled employee's face descriptors (a
  list of numbers, not photos) from the backend once, then does all face
  detection, liveness (blink) checking, and matching **on-device** using
  [Google MediaPipe Face Mesh](https://developers.google.com/mediapipe)
  (ultra-fast 468-point 3D landmark tracking running in WebAssembly). Raw
  camera frames never leave the device.
- When a match is confirmed, the kiosk sends a small attendance event
  (employee id, event type, timestamp, confidence score) to the backend
  over HTTPS. If the network is down, events queue in `localStorage` and
  sync automatically once connectivity returns.
- The **admin panel** is where you add employees, capture their face
  samples (also done locally in the browser, then uploaded as
  descriptors), register kiosks, run reports, and review the audit log.
- The **backend** is a stateless-ish Express API backed by SQLite
  (swap in Postgres later by changing `backend/src/db/init.js` if you
  need multi-instance scaling — the SQL is close to portable).

## 2. Requirements

- Node.js 18+ and npm
- A modern browser with camera access (Chrome/Edge recommended) on
  whatever device will act as the kiosk
- Internet access on the kiosk/admin devices, at least the first time,
  to fetch face-api.js and its model files from the CDN (after that,
  browsers cache them)

## 3. Setup

```bash
cd backend
npm install
cp .env.example .env        # edit JWT_SECRET and the bootstrap admin password
npm start                   # starts the API on http://localhost:4000
```

On first run the server prints a default admin login (from `.env`) if no
admin account exists yet. **Change that password immediately** via the
admin panel or the `/api/auth/change-password` endpoint.

Optionally seed a demo store + kiosk:

```bash
npm run seed
```

This prints a kiosk ID and API key **once** — save them, you'll need
them for step 5.

### Serve the frontend

Any static file server works. From the `frontend/` folder:

```bash
npx serve .
# or: python3 -m http.server 8080
```

Then open:
- Admin panel: `http://localhost:8080/admin/index.html`
- Kiosk: `http://localhost:8080/kiosk/index.html`

## 4. First login (admin panel)

1. Open the admin panel, enter the backend URL (`http://localhost:4000`
   by default), and sign in with the bootstrap admin credentials from
   `.env`.
2. Add an employee (Employees → Add employee).
3. Click **Enroll** next to that employee, allow camera access, and
   capture 3–5 face samples (slightly different angles/expressions
   improve match reliability). Save.
4. Go to **Kiosks → Register kiosk**, give it a code/name. The kiosk ID
   and API key are shown once — copy them.

## 5. First run (kiosk)

1. Open the kiosk page on the device that will sit at the entrance.
2. On first load it asks for the backend URL, kiosk ID, and API key —
   enter what you copied in step 4.
3. Allow camera access. The kiosk downloads the enrolled face
   descriptors and starts scanning.
4. An enrolled employee steps up, the kiosk detects the face, asks for
   a natural blink (liveness check), then logs a check-in. The next
   scan for the same person automatically logs a check-out.

## 6. Key design decisions (matching the spec)

- **Local biometric processing**: descriptors are computed and matched
  in the kiosk's browser; only the match result (not the image) is sent
  to the cloud.
- **Duplicate-event protection**: the backend rejects/flags a second
  event of the same type for the same employee within a configurable
  cooldown window (`DUPLICATE_EVENT_COOLDOWN_MINUTES` in `.env`).
- **Idempotent sync**: every event carries a client-generated
  `eventClientId`; resubmitting it (e.g. after a dropped connection)
  never creates a duplicate row.
- **Offline resilience**: the kiosk queues events in `localStorage` and
  flushes them via `POST /api/attendance/batch` on a timer.
- **Audit trail**: every admin action (employee/kiosk CRUD, enrollment,
  manual corrections, logins) is written to `audit_log`.
- **Kiosk credentials**: each kiosk gets its own API key, stored only
  as a bcrypt hash server-side, so a compromised kiosk can be disabled
  or rotated individually without affecting others.

## 7. Before going live in a real store

This is a complete, tested reference implementation, but a few things
are inherently environment-specific and need your own validation —
no amount of code can substitute for testing against your actual
hardware and employees:

- **Tune `FACE_MATCH_THRESHOLD`** (backend `.env`) and the kiosk's
  `MATCH_THRESHOLD` constant against your real enrolled employees and
  store lighting. 0.5 is a reasonable face-api.js starting point, not a
  guarantee.
- **Serve everything over HTTPS** in production (camera access and
  good security practice both require it outside `localhost`). Put the
  backend behind a reverse proxy (Caddy/nginx) with a real TLS cert.
- **Set a strong, unique `JWT_SECRET`** and rotate the bootstrap admin
  password before deployment.
- **Check local biometric-data and employee-monitoring law** in your
  jurisdiction (e.g. consent requirements, retention limits) before
  collecting face data from employees — this varies by state/country
  and isn't something a codebase can decide for you.
- **Back up `backend/data/attendance.db`** on a schedule; it's a single
  SQLite file. For multiple stores/high write volume, migrate to
  Postgres.
- The blink-based liveness check is a reasonable deterrent against a
  printed photo but is not a certified anti-spoofing solution; if
  spoofing risk is a real concern for your deployment, pair it with a
  commercial liveness SDK.

## 8. API surface

All endpoints are under `/api`. Admin endpoints require
`Authorization: Bearer <jwt>`; kiosk endpoints require `X-Kiosk-Id` and
`X-Kiosk-Key` headers.

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/login` | Admin login |
| GET/POST/PUT/DELETE | `/employees` | Employee CRUD |
| POST/DELETE | `/employees/:id/enroll` | Save/clear face descriptors |
| GET | `/employees/descriptors/sync` | Kiosk downloads the roster |
| POST | `/attendance` | Kiosk submits one event |
| POST | `/attendance/batch` | Kiosk flushes offline queue |
| POST | `/attendance/manual` | Admin manual correction |
| GET | `/attendance` | Admin queries events |
| GET/POST | `/kiosks` | Kiosk management |
| POST | `/kiosks/heartbeat` | Kiosk health ping |
| GET | `/reports/daily` \| `/reports/range` | Reports |
| GET | `/audit` | Audit log |
| GET | `/dashboard/summary` | Dashboard stats |

Full request/response shapes are readable directly in
`backend/src/routes/*.js` — each route is short and self-documenting.
