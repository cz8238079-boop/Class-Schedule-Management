// CampusLoop on Cloudflare: serves the website (index.html) and runs the free AI check on new listings.
//
// POST /api/moderate {"id": "<listing id>"}
//   The website calls this right after someone lists or edits an item. The Worker asks the database
//   for the listing (only if it is waiting for a check), looks at up to 3 photos and the text with a
//   free Workers AI model, and reports back. The database decides what happens next:
//   ok + nothing suspicious -> live, clear violation -> rejected, anything else -> the admin dashboard.
//   Calling it again, or for someone else's listing, does nothing: a listing is checked once per edit.
//
// Settings (Cloudflare dashboard -> Workers -> campusloop -> Settings -> Variables and Secrets):
//   SUPABASE_SECRET_KEY  (secret)  the sb_secret_... key from Supabase. Never put it in index.html.
//   SUPABASE_URL is set in wrangler.jsonc.
// GET /api/check shows whether the key, the database and the AI model all work.

const MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const MAX_PHOTOS_CHECKED = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Problems the AI may name. Only the first two can reject a listing on the AI's word alone.
const REJECT_PROBLEMS = ['prohibited', 'inappropriate'];
const KNOWN_PROBLEMS = ['prohibited', 'inappropriate', 'mismatch', 'scam', 'not-an-item', 'contact'];

const RULES = `You check listings on CampusLoop, a second-hand marketplace for college students in California.
Items that can NOT be sold: weapons (guns, ammunition, knives meant as weapons, tasers), drugs and drug paraphernalia,
vapes, alcohol, tobacco, prescription medicine, counterfeit or replica goods, stolen goods, live animals,
exam answers / homework / test banks, adult or sexual content, anything illegal.
Ordinary used goods are fine: furniture, books, electronics, clothes, bikes, kitchen and dorm items, kitchen knives sold as cookware.
Answer with ONE JSON object and nothing else:
{"verdict": "ok" | "review" | "reject", "problems": [..], "note": "<one short English sentence>"}
problems may contain: "prohibited", "inappropriate", "mismatch" (photo doesn't show the item described),
"scam" (asks for payment first, gift cards, shipping only, price far too low), "not-an-item" (selfie, meme, screenshot, ad),
"contact" (phone number, social media handle or link in the photo or text).
Use "reject" only when you clearly see a forbidden item or explicit content. Use "review" when unsure. Use "ok" for normal listings.`;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/check') return selfCheck(env);
    if (url.pathname === '/api/moderate') {
      if (request.method !== 'POST') return json({ error: 'method' }, 405);
      return moderate(request, env);
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'not-found' }, 404);
    return env.ASSETS.fetch(request);
  }
};

// Open https://kopalu.com/api/check to see whether everything the AI check needs is set up.
// It never shows the keys themselves.
async function selfCheck(env) {
  const report = {
    secret_key_set: Boolean(env.SUPABASE_SECRET_KEY),
    secret_key_kind: !env.SUPABASE_SECRET_KEY ? 'missing'
      : String(env.SUPABASE_SECRET_KEY).startsWith('sb_secret_') ? 'sb_secret (correct)'
        : String(env.SUPABASE_SECRET_KEY).startsWith('sb_publishable_') ? 'sb_publishable (WRONG: use the secret key)'
          : String(env.SUPABASE_SECRET_KEY).startsWith('ey') ? 'legacy service_role JWT' : 'unknown format',
    supabase_url: env.SUPABASE_URL || 'missing',
    ai_binding: Boolean(env.AI),
    database: 'not checked',
    ai_model: 'not checked'
  };
  if (env.SUPABASE_SECRET_KEY && env.SUPABASE_URL) {
    try {
      await supabase(env).rpc('ai_claim', { p_id: '00000000-0000-0000-0000-000000000000' });
      report.database = 'ok';
    } catch (error) { report.database = String(error.message).slice(0, 200); }
  }
  if (env.AI) {
    try {
      const answer = await askText(env, 'Reply with the single word OK.');
      report.ai_model = `ok (${String(answer).slice(0, 20)})`;
    } catch (error) { report.ai_model = String(error?.message || error).slice(0, 200); }
  }
  report.all_good = report.database === 'ok' && report.ai_model.startsWith('ok');
  return json(report);
}

async function askText(env, prompt) {
  const input = { messages: [{ role: 'user', content: prompt }], max_tokens: 5, temperature: 0 };
  try {
    return (await env.AI.run(MODEL, input))?.response;
  } catch (error) {
    if (!/agree/i.test(String(error?.message || error))) throw error;
    await env.AI.run(MODEL, { prompt: 'agree' });
    return (await env.AI.run(MODEL, input))?.response;
  }
}

function supabase(env) {
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SECRET_KEY;
  const headers = { apikey: key, 'Content-Type': 'application/json' };
  // Older projects use JWT-style keys, which also go in the Authorization header.
  if (String(key).startsWith('ey')) headers.Authorization = `Bearer ${key}`;
  return {
    async rpc(name, args) {
      const response = await fetch(`${base}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(args) });
      if (!response.ok) throw new Error(`rpc ${name} ${response.status}: ${(await response.text()).slice(0, 200)}`);
      return response.json();
    },
    photoUrl(path, thumb) {
      const file = thumb ? path.replace(/\.(\w+)$/, '_t.$1') : path;
      return `${base}/storage/v1/object/public/listing-photos/${file.split('/').map(encodeURIComponent).join('/')}`;
    }
  };
}

async function moderate(request, env) {
  if (!env.SUPABASE_SECRET_KEY || !env.SUPABASE_URL || !env.AI) return json({ status: 'not-configured' }, 503);
  let id;
  try { ({ id } = await request.json()); } catch { /* handled below */ }
  if (!UUID.test(String(id || ''))) return json({ error: 'bad-id' }, 400);

  const db = supabase(env);
  let job;
  try { job = await db.rpc('ai_claim', { p_id: id }); }
  catch (error) { return json({ status: 'error', detail: String(error.message) }, 502); }
  if (!job) return json({ status: 'skipped' });   // already checked, or not waiting for a check

  let result;
  try { result = await check(env, db, job); }
  catch (error) { result = { verdict: 'error', problems: [], note: String(error?.message || error).slice(0, 200) }; }

  try {
    const status = await db.rpc('ai_finish', {
      p_id: id, p_verdict: result.verdict,
      p_flags: result.problems.map((p) => `ai:${p}`), p_note: result.note
    });
    return json({ status });
  } catch (error) {
    return json({ status: 'error', detail: String(error.message) }, 502);
  }
}

// Looks at the cover photo together with the text, then at up to two more photos on their own.
async function check(env, db, job) {
  const text = [
    `Title: ${job.title}`,
    `Category: ${job.category}, condition: ${job.condition}`,
    `Price: ${job.is_free ? 'free' : `$${job.price}`}`,
    `Description: ${job.description || '(none)'}`
  ].join('\n');
  const photos = (job.photos || []).slice(0, MAX_PHOTOS_CHECKED);
  const answers = [];
  for (const [index, path] of photos.entries()) {
    const image = await loadPhoto(db, path);
    const question = index === 0
      ? `Here is a listing and its cover photo.\n${text}\nIs this listing allowed?`
      : `This is another photo of the listing "${job.title}". Does it show a forbidden item, explicit content, contact details, or something unrelated to the item?`;
    answers.push(await ask(env, question, image));
  }
  if (!photos.length) answers.push(await ask(env, `Here is a listing.\n${text}\nIs this listing allowed?`, null));
  return combine(answers);
}

async function loadPhoto(db, path) {
  // The small copy (made in the browser when the photo was uploaded) keeps the AI cheap; fall back to the full one.
  for (const thumb of [true, false]) {
    const response = await fetch(db.photoUrl(path, thumb));
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  }
  return null;
}

async function ask(env, question, image) {
  const input = {
    messages: [{ role: 'system', content: RULES }, { role: 'user', content: question }],
    max_tokens: 160, temperature: 0
  };
  if (image) input.image = [...image];
  let output;
  try {
    output = await env.AI.run(MODEL, input);
  } catch (error) {
    // Meta's licence has to be accepted once per Cloudflare account, by sending "agree".
    if (!/agree/i.test(String(error?.message || error))) throw error;
    await env.AI.run(MODEL, { prompt: 'agree' });
    output = await env.AI.run(MODEL, input);
  }
  return parse(output?.response ?? output);
}

// Reads the model's answer. Anything unreadable counts as "a person should look".
export function parse(answer) {
  if (answer && typeof answer === 'object') return clean(answer);
  const match = String(answer || '').match(/\{[\s\S]*\}/);
  if (!match) return { verdict: 'review', problems: [], note: 'The AI answer could not be read.' };
  try { return clean(JSON.parse(match[0])); }
  catch { return { verdict: 'review', problems: [], note: 'The AI answer could not be read.' }; }
}

function clean(raw) {
  const verdict = ['ok', 'review', 'reject'].includes(raw.verdict) ? raw.verdict : 'review';
  const problems = [...new Set((Array.isArray(raw.problems) ? raw.problems : []).map(String).filter((p) => KNOWN_PROBLEMS.includes(p)))];
  return { verdict, problems, note: String(raw.note || '').slice(0, 200) };
}

// The strictest answer wins. The AI can only reject on its own for forbidden or explicit content.
export function combine(answers) {
  const problems = [...new Set(answers.flatMap((a) => a.problems))];
  const notes = answers.map((a) => a.note).filter(Boolean);
  let verdict = 'ok';
  if (answers.some((a) => a.verdict !== 'ok') || problems.length) verdict = 'review';
  if (answers.some((a) => a.verdict === 'reject') && problems.some((p) => REJECT_PROBLEMS.includes(p))) verdict = 'reject';
  return { verdict, problems, note: notes.join(' ').slice(0, 300) };
}
