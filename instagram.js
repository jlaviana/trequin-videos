// Instagram (API com Login do Facebook): sobe o Reel direto do Mac (upload resumível) e publica.
// Doc: developers.facebook.com/documentation/instagram-platform/content-publishing
// O Instagram não agenda pela API: a fila do app (server.js) publica na hora, com o app aberto.
const fs = require('fs');
const path = require('path');

const ARQ = () => process.env.INSTAGRAM_ARQ || path.join(__dirname, '..', 'data', 'instagram.json'); // token: fora do git
const VER = process.env.META_API_VERSION || 'v27.0';
const GRAPH = () => `${process.env.META_GRAPH_URL || 'https://graph.facebook.com'}/${VER}`;
const RUPLOAD = () => `${process.env.META_RUPLOAD_URL || 'https://rupload.facebook.com'}/ig-api-upload/${VER}`;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function graph(caminho, { metodo = 'GET', params = {}, token } = {}) {
  const q = new URLSearchParams({ ...params, ...(token ? { access_token: token } : {}) });
  const url = `${GRAPH()}/${caminho}${metodo === 'GET' ? `?${q}` : ''}`;
  const r = await fetch(url, metodo === 'GET' ? {} : { method: metodo, body: q });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Instagram: ${j.error?.message || r.status}`);
  return j;
}

const conta = () => { try { return JSON.parse(fs.readFileSync(ARQ(), 'utf8')); } catch { return null; } };

// Recebe o token de usuário colado do Graph API Explorer. Com META_APP_ID/SECRET troca por um de 60 dias;
// o token da página tirado dele não expira. Guarda a página que tem Instagram profissional ligado.
async function conectar(tokenUsuario) {
  let tk = String(tokenUsuario || '').trim();
  if (!tk) throw new Error('Cole o token do Graph API Explorer');
  const { META_APP_ID: id, META_APP_SECRET: secret } = process.env;
  if (id && secret) tk = (await graph('oauth/access_token', { params: { grant_type: 'fb_exchange_token', client_id: id, client_secret: secret, fb_exchange_token: tk } })).access_token;
  const { data = [] } = await graph('me/accounts', { params: { fields: 'name,access_token,instagram_business_account{id,username}' }, token: tk });
  const pag = data.find((p) => p.instagram_business_account);
  if (!pag) throw new Error('Nenhuma página do Facebook com Instagram profissional ligado nesse token');
  const c = { token: pag.access_token, igId: pag.instagram_business_account.id, usuario: pag.instagram_business_account.username, pagina: pag.name, longo: Boolean(id && secret) };
  fs.mkdirSync(path.dirname(ARQ()), { recursive: true });
  fs.writeFileSync(ARQ(), JSON.stringify(c), { mode: 0o600 });
  return { usuario: c.usuario, pagina: c.pagina, longo: c.longo };
}

// Com videoUrl (link público, ex. release do GitHub) a Meta baixa o vídeo sozinha: é o único jeito que funciona
// pra Reels acima de ~35 s (o upload resumível dá ProcessingFailedError no fim). Sem link, sobe pelo rupload.
async function publicar({ arquivo, legenda, comentario, videoUrl }) {
  const c = conta();
  if (!c) throw new Error('Conecte o Instagram primeiro');
  // is_ai_generated: marca "feito com IA" (regra do João: marcar conteúdo de IA nas redes).
  const base = { media_type: 'REELS', caption: legenda.slice(0, 2200), share_to_feed: 'true', is_ai_generated: 'true' };
  const cont = await graph(`${c.igId}/media`, { metodo: 'POST', token: c.token, params: videoUrl ? { ...base, video_url: videoUrl } : { ...base, upload_type: 'resumable' } });
  if (!videoUrl) {
    const tam = fs.statSync(arquivo).size;
    const up = await fetch(`${RUPLOAD()}/${cont.id}`, {
      // Corpo inteiro com Content-Length: com stream o fetch manda chunked e o rupload recusa (400 "Invalid Header format").
      method: 'POST', headers: { Authorization: `OAuth ${c.token}`, offset: '0', file_size: String(tam), 'X-Entity-Length': String(tam) },
      body: fs.readFileSync(arquivo),
    });
    const uj = await up.json().catch(() => ({}));
    if (!up.ok || uj.success === false) throw new Error(`Upload pro Instagram falhou (${up.status}): ${uj.debug_info?.message || ''}`);
  }
  for (let i = 0; ; i++) {
    const { status_code: st } = await graph(cont.id, { params: { fields: 'status_code' }, token: c.token });
    if (st === 'FINISHED') break;
    if (st === 'ERROR' || st === 'EXPIRED') throw new Error(`Instagram não processou o vídeo (${st})`);
    if (i >= 120) throw new Error('Instagram demorou mais de 10 min pra processar');
    await espera(Number(process.env.IG_ESPERA_MS || 5000));
  }
  const { id } = await graph(`${c.igId}/media_publish`, { metodo: 'POST', params: { creation_id: cont.id }, token: c.token });
  const { permalink } = await graph(id, { params: { fields: 'permalink' }, token: c.token }).catch(() => ({}));
  // Comentário logo depois de publicar; se falhar o post continua valendo (fixar é no app, não tem API).
  let aviso;
  if (comentario) await graph(`${id}/comments`, { metodo: 'POST', params: { message: comentario.slice(0, 2200) }, token: c.token }).catch((e) => { aviso = `Post saiu, mas o comentário não: ${e.message}`; });
  return { id, url: permalink || null, ...(comentario && !aviso ? { comentado: true } : {}), ...(aviso ? { aviso } : {}) };
}

// "Comenta LUZ que a gente te manda o link": responde em DM (resposta privada) cada comentário com a palavra.
// Uma DM por comentário, até 7 dias depois do comentário (regra da Meta). `feitos` = ids já tentados (não repete).
// Fora dos testadores do app, só funciona depois da Revisão do App da Meta (instagram_manage_messages).
const normal = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const temPalavra = (texto, palavra) => normal(texto).split(/[^\p{L}\p{N}]+/u).includes(normal(palavra));
async function responderComentarios(mediaId, palavra, mensagem, feitos = []) {
  const c = conta();
  if (!c) throw new Error('Conecte o Instagram primeiro');
  const { data = [] } = await graph(`${mediaId}/comments`, { params: { fields: 'id,text,username,timestamp', limit: '50' }, token: c.token });
  const novos = data.filter((k) => !feitos.includes(k.id) && k.username !== c.usuario && temPalavra(k.text, palavra) && Date.now() - new Date(k.timestamp) < 7 * 864e5);
  const out = { tentados: [], enviados: 0, erro: null };
  for (const k of novos) {
    out.tentados.push(k.id);
    try {
      await graph('me/messages', { metodo: 'POST', params: { recipient: JSON.stringify({ comment_id: k.id }), message: JSON.stringify({ text: mensagem.slice(0, 1000) }) }, token: c.token });
      out.enviados++;
    } catch (e) { out.erro = e.message; }
  }
  return out;
}

// Métricas por Reel. Aceita id de mídia (da agenda) ou o shortcode do link (/reel/<code>/).
async function metricas(chaves) {
  if (!chaves.length) return {};
  const c = conta();
  if (!c) throw new Error('Conecte o Instagram primeiro');
  const { data: midias = [] } = await graph(`${c.igId}/media`, { params: { fields: 'id,permalink', limit: '100' }, token: c.token });
  const porCodigo = Object.fromEntries(midias.map((m) => [(m.permalink || '').split('/').filter(Boolean).pop(), m.id]));
  const out = {};
  for (const k of chaves) {
    const id = /^\d+$/.test(k) ? k : porCodigo[k];
    if (!id) continue;
    const { data = [] } = await graph(`${id}/insights`, { params: { metric: 'views,reach,saved,shares,likes,comments,ig_reels_avg_watch_time' }, token: c.token });
    const v = Object.fromEntries(data.map((m) => [m.name, m.values?.[0]?.value ?? m.total_value?.value]));
    out[k] = { views: v.views, alcance: v.reach, salvos: v.saved, compartilhamentos: v.shares, curtidas: v.likes, comentarios: v.comments, tempo_medio_s: v.ig_reels_avg_watch_time != null ? Math.round(v.ig_reels_avg_watch_time / 100) / 10 : undefined };
  }
  return out;
}

module.exports = { metricas, conta, conectar, publicar, responderComentarios, temPalavra };
