import { createApp } from './src/app.js';
import * as engine from './src/engine.js';
import { log } from './src/db.js';

const port = Number(process.env.PORT || 3123);
const app = createApp({ port });

app.listen(port, '127.0.0.1', () => {
  log('info', `Social Media Scheduler running at http://localhost:${port}`);
  engine.start();
});
