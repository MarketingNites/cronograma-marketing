// Guarda el calendario del equipo en Netlify Blobs. Cada tarjeta va en su propia clave,
// así dos personas que editan tarjetas distintas nunca se pisan.
import { getStore } from '@netlify/blobs';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import inicial from '../datos-iniciales.mjs';

const BASE = new Map(inicial.map((x) => [x.id, x]));
const ID = /^(config\/(alertas|colores)|[\w-]{1,40})$/;
const cache = new Map(); // clave -> { etag, data }
const validas = new Set();
const huella = (t) => createHash('sha256').update(t).digest('hex');
const llave = (id) => (id.startsWith('config/') ? id : 't/' + id);
const cifrar = (clave, sal) => scryptSync(clave, sal, 32).toString('hex');
const igual = (a, b) => { const x = Buffer.from(huella(a)), y = Buffer.from(huella(b)); return timingSafeEqual(x, y); };
const json = (x) => Response.json(x, { headers: { 'Cache-Control': 'no-store' } });

const fija = () => globalThis.Netlify?.env?.get('CLAVE_EQUIPO') || ''; // opcional: reemplaza a la clave elegida en la página
const acceso = (s) => s.get('acceso', { type: 'json' });

async function puede(s, clave) {
  if (typeof clave !== 'string' || !clave) return false;
  if (fija()) return igual(clave, fija());
  if (validas.has(huella(clave))) return true;
  const a = await acceso(s);
  if (!a || !igual(cifrar(clave, a.sal), a.hash)) return false;
  validas.add(huella(clave));
  return true;
}

async function porTandas(lista, f) {
  const r = [];
  for (let i = 0; i < lista.length; i += 20) r.push(...(await Promise.all(lista.slice(i, i + 20).map(f))));
  return r;
}

const listar = async (s) => new Map((await s.list()).blobs.filter((b) => b.key !== 'acceso').map((b) => [b.key, b.etag]));
const version = (m) => huella([...m].map(([k, e]) => k + ':' + e).sort().join('\n'));

async function estado(s, m) {
  await porTandas([...m], async ([k, etag]) => {
    if (cache.get(k)?.etag === etag) return;
    const x = await s.getWithMetadata(k, { type: 'json' });
    if (x) cache.set(k, { etag, data: x.data });
  });
  const items = new Map([...BASE].map(([id, x]) => [id, { ...x, _v: 'base' }])), config = {};
  for (const [k, etag] of m) {
    const d = cache.get(k)?.data;
    if (!d) continue;
    if (k.startsWith('config/')) config[k] = d;
    else if (d.deleted) items.delete(k.slice(2));
    else items.set(k.slice(2), { ...d, id: k.slice(2), _v: etag });
  }
  return { ok: true, v: version(m), items: [...items.values()], config };
}

async function guardar(s, cambios) {
  if (!Array.isArray(cambios) || !cambios.length || cambios.length > 1000) return { error: 'pedido' };
  for (const c of cambios) {
    if (!c || !ID.test(c.id) || (c.valor && (typeof c.valor !== 'object' || JSON.stringify(c.valor).length > 50000))) return { error: 'pedido' };
  }
  const hechos = await porTandas(cambios, async ({ id, valor }) => {
    const k = llave(id);
    if (!valor && !BASE.has(id)) { await s.delete(k); return [k, null]; }
    const { _v, ...d } = valor || { deleted: true };
    // si alguien cambió esta tarjeta mientras tanto, no se escribe
    const r = await s.setJSON(k, d, !_v ? {} : _v === 'base' ? { onlyIfNew: true } : { onlyIfMatch: _v });
    if (!r.modified) return [k, false];
    return [k, r.etag, d];
  });
  const m = await listar(s);
  let conflicto = false;
  for (const [k, etag, d] of hechos) {
    if (etag === false) conflicto = true;
    else if (etag === null) m.delete(k);
    else if (etag) { m.set(k, etag); cache.set(k, { etag, data: d }); }
  }
  const e = await estado(s, m);
  return conflicto ? { ...e, error: 'conflicto' } : e;
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('El calendario está conectado.');
  try {
    const p = await req.json();
    const s = getStore({ name: 'calendario-marketing', consistency: 'strong' });
    if (p.op === 'hay') return json({ hay: !!(fija() || (await acceso(s))) });
    if (p.op === 'crear') {
      if (typeof p.clave !== 'string' || p.clave.length < 8 || p.clave.length > 200) return json({ error: 'pedido' });
      if (fija()) return json({ error: 'ya' });
      const sal = randomBytes(16).toString('hex');
      const { modified } = await s.setJSON('acceso', { sal, hash: cifrar(p.clave, sal) }, { onlyIfNew: true });
      return json(modified ? { ok: true } : { error: 'ya' });
    }
    if (!(await puede(s, p.clave))) return json({ error: 'clave' });
    if (p.op === 'guardar') return json(await guardar(s, p.cambios));
    if (p.op === 'leer') {
      const m = await listar(s), v = version(m);
      return json(p.v === v ? { igual: true, v } : await estado(s, m));
    }
    return json({ error: 'pedido' });
  } catch (e) {
    console.error(e);
    return new Response('Error', { status: 500 });
  }
};

export const config = { path: '/api/calendario' };
