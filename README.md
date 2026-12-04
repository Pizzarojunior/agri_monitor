# AgriLens Smart Farming Monitoring System

A responsive smart-farming web application with farm zones, sensor readings, irrigation controls, alerts, crop image analysis, activity scheduling, reports, and a contextual FarmAI assistant. Newly created accounts start without farm, sensor, weather, tank, or alert data.

FarmAI uses local intent matching and the signed-in user's saved farm data to answer questions about zones, readings, irrigation, weather, alerts, crops, and moisture history. Each account's conversation is stored in SQLite and loaded from that account's own chat history. It does not send prompts or farm data to an external AI service, and it reports when data is missing rather than inventing readings.

## Accounts and database

The server stores farmer accounts, password hashes, email-verification challenges, login sessions, and each account's farm dashboard data in SQLite at `data/agrilens.sqlite`. The database is created automatically on first startup. Passwords and one-time codes are hashed with Node.js `scrypt`; the browser receives an HTTP-only session cookie only after email verification and a subsequent sign-in. All farm API routes require that session and read/write only the signed-in account's farm-data row; zone references are checked against that account's own zones. New accounts remain empty until their owners enter farm details and readings.

After signing in, use **Set up my farm** to enter a farm and first zone. Enter one or more crop names for a zone, separated by commas; crop names are free text and are not restricted to the yield dataset. In **Farm Zones**, use **Edit zone** to change its details without changing sensor history, or **Delete zone** to remove it. Deleting a zone stops its active irrigation and keeps related activity and alert history. Sensor readings are optional during setup and can be entered later from **Farm Zones**; each reading is recorded in the moisture-trend history. New accounts do not inherit the demo farm, simulated readings, weather, tank level, alerts, or history.

After a farm and zone are set up, the app generates clearly labeled simulated moisture, temperature, humidity, and pH readings every 10 seconds. These are not measurements from physical sensors. The current outdoor temperature is fetched from Open-Meteo every 15 minutes using the saved farm location; only that location is sent to Open-Meteo, and the server needs internet access. Sensor values refresh in the dashboard automatically while it is open.

Open the site and select **Create account**. Configure email delivery in the ignored local `.env` file. For Brevo SMTP, set `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, your Brevo SMTP login in `SMTP_USER` and SMTP key in `SMTP_PASS`, and a verified sender address in `SMTP_FROM`. Alternatively, set both `BREVO_API_KEY` and verified `BREVO_SENDER_EMAIL` to use Brevo's API; if both methods are configured, the API is used. Keep `.env` private and never commit credentials:

```powershell
Copy-Item .env.example .env
notepad .env
```

Restart the server, create the account, enter the emailed six-digit code, then sign in. Email delivery sends the same six-digit OTP used by the app; codes expire after 10 minutes, allow five attempts, and can be resent once per minute. Passwords must be at least 10 characters.

Without Brevo or SMTP settings, account creation responds with a configuration error and does not create an account or grant access. The SQLite database is local application data and is excluded from Git; back it up separately if you deploy or move the application.

The app uses Node's built-in `node:sqlite` module (Node.js 22.5 or newer).

## Run

```powershell
npm.cmd install
npm.cmd start
```

Open <http://localhost:3000>.

## API

- `POST /api/auth/register`
- `POST /api/auth/verify-email`
- `POST /api/auth/login`
- `POST /api/farms`
- `PUT /api/zones/:id`
- `DELETE /api/zones/:id`
- `GET /api/dashboard`
- `POST /api/readings`
- `POST /api/irrigation`
- `POST /api/alerts/:id/read`
- `POST /api/alerts/read-all`
- `POST /api/activities`
- `POST /api/image-analysis`
- `GET /api/chat/history`
- `POST /api/chat`
- `GET /api/report.csv`
- `POST /api/yield/predict`

## Crop yield model

Train the user-supplied Ghana crop production dataset:

```powershell
node .\train_yield_model.js
```

The source CSV is stored at `data/crop_yield.csv`; the trained model is stored in `data/yield_model.json`. Training uses crop, region, district, year, and reported area to estimate yield. Rows without a positive numeric yield are excluded; production is not used as a model feature because it is derived from yield and area.

The trainer reports R-squared, MAE, and MAPE-based score on a temporal holdout: all valid rows from the latest year are held out while the model is evaluated, then the final model is retrained on all valid years. These metrics describe this dataset only and are not a guarantee of prediction accuracy for new farms or future years.

The prediction form and `POST /api/yield/predict` endpoint use only crop, region, district, year, and area values represented in the model. The supplied data covers 2013–2017; it cannot support future-year estimates without newer training records.
