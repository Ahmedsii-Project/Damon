import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import events from 'events';
import code from './pair.js';

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __path = dirname(__filename);
const PORT = process.env.PORT || 3877;

events.EventEmitter.defaultMaxListeners = 500;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use('/code', code);

app.get('/pair', (req, res) => {
  res.sendFile(join(__path, 'pair.html'));
});

app.get('/', (req, res) => {
  res.sendFile(join(__path, 'main.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

const PING_URL = process.env.RENDER_EXTERNAL_URL || 'https://damon-337w.onrender.com';

setInterval(() => {
  fetch(PING_URL)
    .then(() => console.log('✅ Self ping successful'))
    .catch(err => console.error('❌ Self ping failed:', err?.message || err));
}, 13 * 60 * 1000);

export default app;
