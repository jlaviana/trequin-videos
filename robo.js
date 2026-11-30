// Robô do Insta na nuvem (GitHub Actions do repositório INSTA_REPO, a cada ~15 min): publica sem o Mac aberto.
// O app sobe o vídeo como anexo da release "insta" e põe o post em fila.json; aqui publica o que venceu,
// marca postado/erro e apaga o vídeo. O app lê fila.json de volta (id/url pras DMs e métricas).
// Mesmo arquivo roda no app (lerFila/mudarFila) e no repositório (copiado junto com instagram.js).
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GH = () => process.env.GH_BIN || 'gh';
const REPO = () => process.env.INSTA_REPO || process.env.GITHUB_REPOSITORY || '';
const ARQ = 'fila.json';
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const gh = (...args) => new Promise((ok, falha) => execFile(GH(), args, { maxBuffer: 1e7, timeout: 5 * 60e3 },
  (e, out, err) => (e ? falha(new Error(`GitHub: ${String(err || e.message).trim().split('\n').pop()}`)) : ok(String(out)))));

async function ler() {
  try {
    const j = JSON.parse(await gh('api', `repos/${REPO()}/contents/${ARQ}`));
    return { fila: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')), sha: j.sha };
  } catch (e) { if (/404|Not Found/.test(e.message)) return { fila: [], sha: null }; throw e; }
}
const lerFila = async () => (await ler()).fila;

// Lê, muda e grava com o sha: se o outro lado (app ou robô) gravou no meio, o GitHub recusa e tenta de novo.
async function mudarFila(fn, msg) {
  for (let t = 0; ; t++) {
    const { fila, sha } = await ler();
    const nova = fn(fila);
    const content = Buffer.from(`${JSON.stringify(nova, null, 1)}\n`).toString('base64');
    try { await gh('api', '-X', 'PUT', `repos/${REPO()}/contents/${ARQ}`, '-f', `message=${msg}`, '-f', `content=${content}`, ...(sha ? ['-f', `sha=${sha}`] : [])); return nova; }
    catch (e) { if (t >= 4) throw e; await espera(1500 * (t + 1)); }
  }
}
const marcar = (id, campos) => mudarFila((f) => f.map((x) => (x.id === id ? { ...x, ...campos } : x)), `insta: ${id} ${campos.estado}`);
const apagarVideo = (nome) => gh('release', 'delete-asset', 'insta', nome, '-y', '-R', REPO()).catch(() => {});
// O agendamento do GitHub Actions é "quando der": em 30/11 rodou 2 vezes em 25 h e o post das 10h não saiu.
// Com o Mac aberto, o app chama o robô na mão quando um post venceu.
const chamar = () => gh('workflow', 'run', 'insta.yml', '-R', REPO());
const vencidos = (fila) => fila.filter((i) => i.estado === 'na fila' && new Date(i.quando) <= new Date()).sort((a, b) => new Date(a.quando) - new Date(b.quando));

async function rodar() {
  // Token da página (não expira) vem dos segredos do repositório.
  if (process.env.IG_TOKEN) {
    const arq = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ig-')), 'instagram.json');
    fs.writeFileSync(arq, JSON.stringify({ token: process.env.IG_TOKEN, igId: process.env.IG_ID }), { mode: 0o600 });
    process.env.INSTAGRAM_ARQ = arq;
  }
  const instagram = require(fs.existsSync(path.join(__dirname, 'instagram.js')) ? './instagram' : '../lib/instagram');
  const fila = await lerFila();
  // "publicando" que sobrou = o robô caiu no meio: não tenta de novo (podia duplicar o post).
  for (const x of fila.filter((i) => i.estado === 'publicando')) await marcar(x.id, { estado: 'erro', erro: 'O robô parou no meio da publicação: confira no Instagram antes de tentar de novo' });
  // Um post por rodada: se vários atrasaram, saem um a cada rodada (rajada travou a conta da Meta em 29/11).
  for (const x of vencidos(fila).slice(0, 1)) {
    await marcar(x.id, { estado: 'publicando' });
    try {
      const r = await instagram.publicar({ videoUrl: `https://github.com/${REPO()}/releases/download/insta/${x.nome}`, legenda: x.legenda, comentario: x.comentario });
      const { id: midia, ...resto } = r; // id do item é da fila; o do post vai em "midia"
      await marcar(x.id, { estado: 'postado', midia, ...resto, em: new Date().toISOString() });
      console.log(`postado ${x.id} ${r.url}`);
    } catch (e) { await marcar(x.id, { estado: 'erro', erro: e.message }); console.log(`erro ${x.id}: ${e.message}`); }
    await apagarVideo(x.nome);
  }
}

if (require.main === module) rodar().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { lerFila, mudarFila, apagarVideo, chamar, vencidos };
