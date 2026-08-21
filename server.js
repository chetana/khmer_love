import express from 'express';
import https from 'https';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = parseInt(process.env.PORT || '8080');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

if (!GEMINI_API_KEY) {
  console.error('❌ GEMINI_API_KEY env var is required');
  process.exit(1);
}

// ── Rate-limit par IP (protection anti-bot / anti-abus de coût) ──────────────
// Ces 3 endpoints appellent Gemini (parfois jusqu'à 3× en cascade pour le TTS) sans
// aucune garde jusqu'ici : un bot qui les spamme fait à la fois exploser la facture
// Gemini (clé API publique) ET le CPU du container (chaque requête tient l'instance
// active plusieurs secondes le temps des appels réseau). Fenêtre glissante en mémoire,
// perdue au scale-to-zero : sans gravité pour une protection anti-abus.
const RL_WINDOW_MS = 60_000;
const RL_MAX = 15; // large pour un usage humain (TTS répété), borne un bot
const rlHits = new Map();
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  return (xff ? xff.split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
}
function rateLimit(req, res, next) {
  const ip = clientIp(req);
  const now = Date.now();
  const hits = (rlHits.get(ip) || []).filter((t) => now - t < RL_WINDOW_MS);
  if (hits.length >= RL_MAX) return res.status(429).json({ error: 'Too many requests' });
  hits.push(now);
  rlHits.set(ip, hits);
  if (rlHits.size > 5000) {
    for (const [k, v] of rlHits) if (!v.some((t) => now - t < RL_WINDOW_MS)) rlHits.delete(k);
  }
  next();
}

// Helper: call Gemini and return { status, data }
async function callGeminiAPI(model, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const geminiRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
  return { status: geminiRes.status, data: await geminiRes.json() };
}

function getTTSAudio(data) {
  return data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
}

// Build an alternative TTS prompt that's harder for Gemini to return 0 bytes on
function buildRetryPrompt(originalText) {
  // Extract the actual text from various prompt formats
  let text = originalText;
  const wordMatch = text.match(/[""]([^""]+)[""]/);
  const sayMatch = text.match(/say this text in (?:Khmer|French): (.+)$/i);
  if (wordMatch) text = wordMatch[1];
  else if (sayMatch) text = sayMatch[1];

  return `You are a Khmer language teacher. Read this aloud for a student: "${text}". Pronounce it naturally at a moderate pace.`;
}

// Main Gemini API endpoint — called directly from the browser (no SDK, no service worker)
app.post('/api/gemini', rateLimit, express.json({ limit: '20mb' }), async (req, res) => {
  const { model, ...body } = req.body;
  if (!model) return res.status(400).json({ error: 'model is required' });

  const isTTS = body.generationConfig?.responseModalities?.includes('AUDIO');
  const ttsText = isTTS ? body.contents?.[0]?.parts?.[0]?.text : null;
  if (isTTS) console.log(`[TTS] model=${model} text="${ttsText}"`);

  try {
    let { status, data } = await callGeminiAPI(model, body);
    let audioData = isTTS ? getTTSAudio(data) : null;

    if (isTTS) {
      const finishReason = data?.candidates?.[0]?.finishReason;
      console.log(`[TTS] attempt=1 status=${status} finishReason=${finishReason} audioBytes=${audioData?.length ?? 0}`);

      // Retry up to 2 times with alternative prompts if we got 0 bytes
      if (!audioData && ttsText && status === 200) {
        for (let attempt = 2; attempt <= 3; attempt++) {
          const retryPrompt = attempt === 2
            ? buildRetryPrompt(ttsText)
            : `Repeat after me in Khmer language, speak clearly: ${ttsText.replace(/^.*?[:：]\s*/, '')}`;

          console.log(`[TTS] retry attempt=${attempt} prompt="${retryPrompt}"`);
          const retryBody = {
            ...body,
            contents: [{ parts: [{ text: retryPrompt }] }],
          };
          const retry = await callGeminiAPI(model, retryBody);
          audioData = getTTSAudio(retry.data);
          const retryFinish = retry.data?.candidates?.[0]?.finishReason;
          console.log(`[TTS] attempt=${attempt} status=${retry.status} finishReason=${retryFinish} audioBytes=${audioData?.length ?? 0}`);

          if (audioData) {
            data = retry.data;
            status = retry.status;
            break;
          }
        }
      }
    }

    res.status(status).json(data);
  } catch (e) {
    console.error('[TTS] Gemini API error:', e);
    res.status(502).json({ error: 'Failed to reach Gemini API' });
  }
});

// Audio transcription — Float32 WAV → texte via Gemini multimodal
app.post('/api/transcribe', rateLimit, express.json({ limit: '20mb' }), async (req, res) => {
  const { audio, mimeType } = req.body;
  if (!audio || !mimeType) return res.status(400).json({ error: 'audio and mimeType required' });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent`;
  try {
    const geminiRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [
          { inlineData: { mimeType, data: audio } },
          { text: 'Transcris exactement ce qui est dit dans cet audio, mot pour mot. Réponds UNIQUEMENT avec le texte transcrit, sans aucun commentaire ni ponctuation ajoutée.' },
        ]}],
        // 2048 (pas 300) : un vocal long ne doit pas voir sa transcription coupée
        generationConfig: { temperature: 0.1, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } },
      }),
    });
    const data = await geminiRes.json();
    if (!geminiRes.ok) return res.status(geminiRes.status).json({ error: data?.error?.message ?? 'Gemini error' });
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
    res.json({ text });
  } catch (e) {
    console.error('Transcribe error:', e);
    res.status(502).json({ error: 'Failed to transcribe audio' });
  }
});

// Legacy proxy for the AI Studio service worker (kept as fallback)
app.use('/gemini-api-proxy', rateLimit, (req, res) => {
  // Pas de express.json() ici (streaming brut vers Gemini) → cap manuel sur Content-Length,
  // sinon ce proxy ouvert accepterait n'importe quelle taille de payload vers l'API Gemini.
  const contentLength = parseInt(req.headers['content-length'] || '0', 10);
  if (contentLength > 20 * 1024 * 1024) return res.status(413).json({ error: 'Payload too large' });

  const originalUrl = new URL(req.url, 'http://localhost');
  originalUrl.searchParams.delete('__applet_proxy');
  const targetPath = originalUrl.pathname + (originalUrl.search || '');

  const options = {
    hostname: 'generativelanguage.googleapis.com',
    path: targetPath,
    method: req.method,
    headers: {
      'content-type': req.headers['content-type'] || 'application/json',
      'x-goog-api-key': GEMINI_API_KEY,
    },
  };

  const proxyReq = https.request(options, (proxyRes) => {
    const skip = new Set(['transfer-encoding', 'connection', 'keep-alive']);
    const fwd = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (!skip.has(k.toLowerCase())) fwd[k] = v;
    }
    res.writeHead(proxyRes.statusCode || 200, fwd);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (e) => {
    console.error('Proxy error:', e.message);
    if (!res.headersSent) res.status(502).json({ error: 'Proxy failed' });
  });

  req.pipe(proxyReq);
});

// Serve the Vite static build
app.use(express.static(path.join(__dirname, 'dist')));

// SPA fallback
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌸 Bong & Oun server on port ${PORT}`);
});
