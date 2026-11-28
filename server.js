import https from 'node:https';
import { createApp } from './src/app.js';
import * as engine from './src/engine.js';
import { log, DATA_DIR } from './src/db.js';
import { ensureCert } from './src/tls.js';

const port = Number(process.env.PORT || 3123);
// HTTPS is only needed for the Facebook login callback (Facebook rejects http:// redirect URLs).
const httpsPort = Number(process.env.HTTPS_PORT || 3443);
const tls = ensureCert(DATA_DIR, log);
const app = createApp({ port, httpsPort: tls ? httpsPort : null });

app.listen(port, '127.0.0.1', () => {
  log('info', `Social Media Scheduler running at http://localhost:${port}`);
  engine.start();
});

if (tls) {
  https.createServer(tls, app)
    .on('error', (e) => log('error', `HTTPS on port ${httpsPort} failed (${e.code || e.message}); Facebook login needs it`))
    .listen(httpsPort, '127.0.0.1', () => log('info', `Secure address for Facebook login: https://localhost:${httpsPort}`));
}
