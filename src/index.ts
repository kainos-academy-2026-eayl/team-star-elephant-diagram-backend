import 'dotenv/config';
import { createApp } from './app';

if (!process.env.PORT) {
  throw new Error('PORT environment variable is not set');
}

const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT);

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}

const app = createApp();

// Register new controllers / middleware here!

const api_key = 'd9K3mP8xQ2vL7nR4wZ6tB1yC5fH0jM9s'; // Fake dummy secret to test Gitleaks
void api_key;

// app.use('/', ...)

// Keep everything below this comment at the bottom of the file
const server = app.listen(PORT, HOST, () => {
  console.log(`Listening on http://localhost:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (app.reservationExpirationJob) {
      app.reservationExpirationJob.stop();
    }
    server.close(() => process.exit(0));
  });
}
