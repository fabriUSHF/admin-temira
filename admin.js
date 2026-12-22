'use strict';
/* TEMIRA — Panel de administración.
   Los datos viven en datos.json del repositorio de la tienda. Solo quien tiene la llave de GitHub puede cambiarlos.
   La llave se guarda cifrada en este navegador (AES-GCM; clave derivada de la contraseña con PBKDF2). */
const REPO = 'fabriUSHF/temira', RAMA = 'main';
const API = 'https://api.github.com/repos/' + REPO + '/contents/';
const RAW = 'https://raw.githubusercontent.com/' + REPO + '/' + RAMA + '/';
const BOVEDA = 'temira_admin_boveda';
const ITERACIONES = 600000, BLOQUEO_MS = 20 * 60 * 1000;
const NOMBRES = { aretes: 'Aretes', dijes: 'Dijes', cadenas: 'Cadenas', anillos: 'Anillos', pulceras: 'Pulseras', juegos: 'Juegos' };

const $ = id => document.getElementById(id);
let llave = null, datos = null, editando = null, temporizador = null, cola = Promise.resolve();

if (window.top !== window.self) { document.documentElement.hidden = true; throw new Error('No se permite abrir el panel dentro de otra página'); }

/* ---------- Cifrado ---------- */
const aB64 = buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const deB64 = t => Uint8Array.from(atob(t.replace(/\s/g, '')), c => c.charCodeAt(0));
async function derivar(pass, sal) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: sal, iterations: ITERACIONES }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function guardarBoveda(token, pass) {
    const sal = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const c = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await derivar(pass, sal), new TextEncoder().encode(token));
    localStorage.setItem(BOVEDA, JSON.stringify({ sal: aB64(sal), iv: aB64(iv), c: aB64(c) }));
}
async function abrirBoveda(pass) {
    const b = JSON.parse(localStorage.getItem(BOVEDA));
    const p = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: deB64(b.iv) }, await derivar(pass, deB64(b.sal)), deB64(b.c));
    return new TextDecoder().decode(p);
}

/* ---------- GitHub ---------- */
async function github(ruta, opciones = {}, token = llave) {
    let r;
    try {
        r = await fetch(API + ruta, { ...opciones, cache: 'no-store', headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token } });
    } catch { throw new Error('Sin conexión con GitHub. Revisa tu internet.'); }
    if (r.ok) return r.json();
    const e = new Error(
        r.status === 401 ? 'La llave de GitHub venció o no es válida. Usa "Olvidé mi contraseña" para poner una nueva.' :
        r.status === 403 || r.status === 404 ? 'La llave no tiene permiso para cambiar la tienda (o GitHub pide esperar un momento).' :
        r.status === 409 || r.status === 422 ? 'Los datos cambiaron en otro dispositivo. Inténtalo de nuevo.' :
        'GitHub respondió con el error ' + r.status + '.');
    e.status = r.status;
    throw e;
}
async function leer(token) {
    const f = await github('datos.json?ref=' + RAMA, {}, token);
    const d = JSON.parse(new TextDecoder().decode(deB64(f.content)));
    if (!Array.isArray(d.productos) || !Array.isArray(d.resenas)) throw new Error('datos.json no tiene el formato esperado.');
    return { d, sha: f.sha };
}
/* Siempre parte de la versión más nueva; si otro dispositivo guardó a la vez, reintenta. */
function cambiar(mensaje, fn) {
    const tarea = cola.then(async () => {
        avisar('Guardando...');
        for (let intento = 0; ; intento++) {
            const { d, sha } = await leer();
            fn(d);
            const content = aB64(new TextEncoder().encode(JSON.stringify(d, null, 2) + '\n'));
            try {
                await github('datos.json', { method: 'PUT', body: JSON.stringify({ message: mensaje, content, sha, branch: RAMA }) });
                datos = d; pintar();
                avisar('Guardado. Se verá en la tienda en 1 o 2 minutos.');
                return;
            } catch (e) {
                if (e.status !== 409 || intento === 3) throw e;
                await new Promise(r => setTimeout(r, 1000 * (intento + 1)));
            }
        }
    });
    cola = tarea.catch(() => {});
    return tarea;
}
const intentar = p => p.catch(e => avisar(e.message, true));
const buscarProducto = (d, id) => {
    const p = d.productos.find(x => x.id === id);
    if (!p) throw new Error('Ese producto ya no existe.');
    return p;
};

/* ---------- Fotos: se reducen y se les quitan los metadatos (ubicación, etc.) ---------- */
async function subirFoto(archivo, lado = 1200) {
    let img;
    try { img = await createImageBitmap(archivo); } catch { throw new Error('No se pudo leer la foto. Usa JPG, PNG o WebP.'); }
    const k = Math.min(1, lado / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
    const aBlob = tipo => new Promise(r => c.toBlob(r, tipo, 0.85));
    let b = await aBlob('image/webp');
    if (!b || b.type !== 'image/webp') b = await aBlob('image/jpeg');
    const ruta = 'img/' + crypto.randomUUID() + (b.type === 'image/webp' ? '.webp' : '.jpg');
    await github(ruta, { method: 'PUT', body: JSON.stringify({ message: 'Agregar foto', content: aB64(await b.arrayBuffer()), branch: RAMA }) });
    return ruta;
}

const MAX_VIDEO = 25 * 1024 * 1024;
async function revisarVideo(archivo) {
    if (!['video/mp4', 'video/webm'].includes(archivo.type)) throw new Error('El video debe ser MP4 o WebM.');
    if (archivo.size > MAX_VIDEO) throw new Error('El video pesa ' + Math.round(archivo.size / 1048576) + ' MB. El máximo es 25 MB.');
    const bytes = new TextDecoder('latin1').decode(await archivo.arrayBuffer());
    if (archivo.type === 'video/mp4' && /av01|hvc1|hev1/.test(bytes) && !bytes.includes('avc1')) throw new Error('Ese video usa un formato que muchos celulares no reproducen. Expórtalo como MP4 H.264.');
    const v = document.createElement('video'), url = URL.createObjectURL(archivo);
    try {
        await new Promise((ok, mal) => { v.onloadedmetadata = () => v.videoWidth ? ok() : mal(); v.onerror = mal; setTimeout(mal, 15000); v.preload = 'metadata'; v.src = url; });
    } catch { throw new Error('El navegador no puede reproducir ese video. Expórtalo como MP4 (H.264).'); }
    finally { v.removeAttribute('src'); URL.revokeObjectURL(url); }
}
const tipoMedio = campo => campo === 'video' ? 'video' : campo.startsWith('musica') ? 'musica' : 'imagen';
async function revisarMusica(archivo) {
    if (!/\.mp3$/i.test(archivo.name)) throw new Error('La música debe ser un archivo MP3.');
    if (archivo.size > 15 * 1048576) throw new Error('La canción pesa ' + Math.round(archivo.size / 1048576) + ' MB. El máximo es 15 MB.');
    const a = new Audio(), url = URL.createObjectURL(archivo);
    try { await new Promise((ok, mal) => { a.onloadedmetadata = ok; a.onerror = mal; setTimeout(mal, 15000); a.preload = 'metadata'; a.src = url; }); }
    catch { throw new Error('No se pudo leer esa canción. Prueba con otro MP3.'); }
    finally { URL.revokeObjectURL(url); }
}
async function subirVideo(archivo) {
    const content = await new Promise((ok, mal) => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.onerror = () => mal(new Error('No se pudo leer el archivo.')); r.readAsDataURL(archivo); });
    const musica = /\.mp3$/i.test(archivo.name);
    const ruta = (musica ? 'audio/' : 'video/') + crypto.randomUUID() + (musica ? '.mp3' : archivo.type === 'video/webm' ? '.webm' : '.mp4');
    await github(ruta, { method: 'PUT', body: JSON.stringify({ message: musica ? 'Agregar música' : 'Agregar video', content, branch: RAMA }) });
    return ruta;
}

/* ---------- Sesión ---------- */
function mostrarLogin() {
    const hay = !!localStorage.getItem(BOVEDA);
    $('formEntrar').hidden = !hay; $('formActivar').hidden = hay;
    $('loginScreen').style.display = 'flex';
    $('dashboard').classList.remove('active');
}
function entrar(token, d) {
    llave = token; datos = d;
    document.querySelectorAll('.login-box').forEach(f => f.reset());
    $('loginScreen').style.display = 'none';
    $('dashboard').classList.add('active');
    pintar(); pintarPagina(); actividad();
}
function salir() {
    llave = null; datos = null; clearTimeout(temporizador);
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    $('listaProductos').replaceChildren(); $('listaResenas').replaceChildren();
    mostrarLogin();
}
function actividad() { if (llave) { clearTimeout(temporizador); temporizador = setTimeout(salir, BLOQUEO_MS); } }
['click', 'keydown', 'scroll'].forEach(e => window.addEventListener(e, actividad, { passive: true }));

function alEnviar(form, error, fn) {
    $(form).addEventListener('submit', async e => {
        e.preventDefault();
        const b = e.target.querySelector('[type=submit]'), texto = b.textContent;
        b.disabled = true; b.textContent = 'Un momento...'; $(error).style.display = 'none';
        try { await fn(); }
        catch (err) { $(error).textContent = err.message; $(error).style.display = 'block'; }
        finally { b.disabled = false; b.textContent = texto; }
    });
}
alEnviar('formEntrar', 'errorEntrar', async () => {
    let t;
    try { t = await abrirBoveda($('passInput').value); } catch { throw new Error('Contraseña incorrecta.'); }
    entrar(t, (await leer(t)).d);
});
alEnviar('formActivar', 'errorActivar', async () => {
    const t = $('llaveInput').value.trim(), p = $('nuevaPass').value;
    if (!/^github_pat_\w+$/.test(t)) throw new Error('Esa llave no es del tipo correcto: debe empezar con github_pat_.');
    if (p !== $('nuevaPass2').value) throw new Error('Las contraseñas no coinciden.');
    const { d } = await leer(t);
    await guardarBoveda(t, p);
    entrar(t, d);
});
$('btnOlvide').addEventListener('click', () => {
    if (confirm('Se borrará el acceso guardado en este dispositivo y tendrás que crear una llave nueva. Tus productos no se pierden. ¿Continuar?')) {
        localStorage.removeItem(BOVEDA); mostrarLogin();
    }
});
$('btnSalir').addEventListener('click', salir);

/* ---------- Pantalla ---------- */
let avisoT;
function avisar(texto, error) {
    const a = $('aviso');
    a.textContent = texto; a.className = 'aviso visible' + (error ? ' error' : '');
    clearTimeout(avisoT); avisoT = setTimeout(() => { a.className = 'aviso'; }, error ? 8000 : 4000);
}
function el(tag, clase, texto) {
    const n = document.createElement(tag);
    if (clase) n.className = clase;
    if (texto != null) n.textContent = texto;
    return n;
}
function boton(texto, clase, fn) {
    const b = el('button', 'btn-action ' + clase, texto);
    b.type = 'button';
    b.addEventListener('click', async () => { b.disabled = true; try { await fn(); } finally { b.disabled = false; } });
    return b;
}
function pintar() {
    const { productos, resenas } = datos;
    $('statTotal').textContent = productos.length;
    $('statAgotados').textContent = productos.filter(p => p.agotado).length;
    $('statOferta').textContent = productos.filter(p => p.oferta).length;
    $('statRebaja').textContent = productos.filter(p => p.rebaja).length;
    $('statResenas').textContent = resenas.length;
    $('statPromedio').textContent = (resenas.reduce((s, r) => s + Number(r.estrellas || 0), 0) / (resenas.length || 1)).toFixed(1);
    pintarProductos(); pintarResenas();
}
function pintarProductos() {
    const q = $('buscar').value.trim().toLowerCase();
    const lista = datos.productos.filter(p => (p.nombre + ' ' + (NOMBRES[p.categoria] || '')).toLowerCase().includes(q));
    $('listaProductos').replaceChildren(...lista.map(p => {
        const card = el('div', 'product-card-admin'), info = el('div', 'admin-info'), acc = el('div', 'admin-actions');
        const img = el('img', 'admin-img'); img.src = RAW + (p.imagen || p.imagen2); img.alt = ''; img.loading = 'lazy';
        info.append(el('h3', '', p.nombre), el('p', '', (NOMBRES[p.categoria] || p.categoria) + ' | ' + (p.precio || 'Consultar')));
        const marca = (si, clase, t) => si && info.append(el('span', 'status-badge status-' + clase, t), ' ');
        marca(p.agotado, 'agotado', 'Agotado'); marca(p.oferta, 'oferta', p.oferta); marca(p.rebaja, 'rebaja', 'Rebaja: ' + p.rebaja);
        marca(p.nuevo, 'nuevo', 'Nuevo'); marca(p.popular, 'popular', 'Popular');
        const alternar = campo => () => intentar(cambiar('Actualizar ' + p.nombre, d => { buscarProducto(d, p.id)[campo] = !p[campo]; }));
        const pedir = (campo, pregunta, limpiar) => () => {
            let v = '';
            if (!p[campo]) { v = prompt(pregunta); if (!v || !v.trim()) return; }
            return intentar((async () => { const x = limpiar(v); await cambiar('Actualizar ' + p.nombre, d => { buscarProducto(d, p.id)[campo] = x; }); })());
        };
        acc.append(
            boton('Editar', 'btn-edit', () => abrirProducto(p)),
            boton(p.agotado ? 'Activar' : 'Agotado', 'btn-toggle', alternar('agotado')),
            boton(p.oferta ? 'Quitar Oferta' : 'Oferta', 'btn-offer', pedir('oferta', 'Escribe el texto de la oferta:', v => v.trim().slice(0, 60))),
            boton(p.rebaja ? 'Quitar Rebaja' : 'Rebaja', 'btn-rebaja', pedir('rebaja', 'Escribe el precio rebajado (ej: Q99.00):', precio)),
            boton(p.nuevo ? 'Quitar Nuevo' : 'Nuevo', 'btn-nuevo', alternar('nuevo')),
            boton(p.popular ? 'Quitar Popular' : 'Popular', 'btn-popular', alternar('popular')),
            boton('Eliminar', 'btn-delete', () => {
                if (confirm('¿Eliminar "' + p.nombre + '" de la tienda?')) return intentar(cambiar('Eliminar ' + p.nombre, d => { d.productos = d.productos.filter(x => x.id !== p.id); }));
            }));
        card.append(img, info, acc);
        return card;
    }));
    if (!lista.length) $('listaProductos').append(el('p', 'vacio', 'No hay productos para mostrar.'));
}
function pintarResenas() {
    const lista = [...datos.resenas].sort((a, b) => (b.fecha || 0) - (a.fecha || 0));
    $('listaResenas').replaceChildren(...lista.map(r => {
        const card = el('div', 'review-card'), info = el('div', 'review-info');
        const n = Math.max(1, Math.min(5, Math.round(Number(r.estrellas)) || 5));
        info.append(el('h3', '', r.nombre || 'Anónimo'), el('div', 'review-stars', '★'.repeat(n) + '☆'.repeat(5 - n)), el('p', 'review-text', '"' + (r.texto || '') + '"'),
            el('div', 'review-date', r.fecha ? new Date(r.fecha).toLocaleDateString('es-GT', { year: 'numeric', month: 'long', day: 'numeric' }) : 'Sin fecha'));
        card.append(info, boton('Eliminar', 'btn-delete', () => {
            if (confirm('¿Eliminar esta reseña de la tienda?')) return intentar(cambiar('Eliminar reseña', d => { d.resenas = d.resenas.filter(x => x.id !== r.id); }));
        }));
        return card;
    }));
    if (!lista.length) $('listaResenas').append(el('p', 'vacio', 'No hay reseñas aún.'));
}

/* ---------- Productos ---------- */
function precio(v) {
    v = v.trim();
    if (!v) return '';
    const n = Number(v.replace(/^q\s*/i, '').replace(/,(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    if (!(n > 0)) throw new Error('El precio "' + v + '" no es válido. Ejemplo: Q150.00');
    return 'Q' + n.toFixed(2);
}
let fotos = {};   // campo -> ruta publicada, File nuevo o ''
document.querySelectorAll('[data-foto]').forEach(c => {
    const campo = c.dataset.foto, input = c.querySelector('input');
    input.addEventListener('change', async () => {
        const a = input.files[0]; input.value = '';
        if (!a) return;
        try { (await createImageBitmap(a)).close(); } catch { return errorFoto('No se pudo leer la imagen. Usa JPG, PNG o WebP.'); }
        errorFoto(''); fotos[campo] = a; vista(c, a);
    });
    c.querySelector('.btn-delete').addEventListener('click', () => { fotos[campo] = ''; vista(c, ''); });
});
function errorFoto(t) { $('errorProducto').textContent = t; $('errorProducto').style.display = t ? 'block' : 'none'; }
function abrirProducto(p) {
    editando = p ? p.id : null;
    $('formProducto').reset(); $('errorProducto').style.display = 'none';
    $('tituloProducto').textContent = p ? 'Editar Producto' : 'Agregar Producto';
    fotos = { imagen: (p && p.imagen) || '', imagen2: (p && p.imagen2) || '' };
    document.querySelectorAll('[data-foto]').forEach(c => vista(c, fotos[c.dataset.foto]));
    if (p) for (const [i, c] of [['pNombre', 'nombre'], ['pDescripcion', 'descripcion'], ['pPrecio', 'precio'], ['pRebaja', 'rebaja'], ['pOferta', 'oferta'], ['pCategoria', 'categoria']]) $(i).value = p[c] || '';
    $('modalProducto').showModal();
}
alEnviar('formProducto', 'errorProducto', async () => {
    const id = editando, nombre = $('pNombre').value.trim();
    if (!nombre) throw new Error('Escribe el nombre del producto.');
    const campos = { nombre, mensaje: nombre, descripcion: $('pDescripcion').value.trim(), precio: precio($('pPrecio').value), rebaja: precio($('pRebaja').value), oferta: $('pOferta').value.trim(), categoria: $('pCategoria').value };
    if (!fotos.imagen && !fotos.imagen2) throw new Error('Elige al menos una imagen.');
    for (const c of ['imagen', 'imagen2']) {
        if (typeof fotos[c] !== 'string') fotos[c] = await subirFoto(fotos[c]);
        campos[c] = fotos[c];
    }
    await cambiar((id ? 'Actualizar ' : 'Agregar ') + nombre, d => {
        if (id) return Object.assign(buscarProducto(d, id), campos);
        const nuevo = String(Math.max(0, ...d.productos.map(p => Number(p.id) || 0), Number(d.ultimoId) || 0) + 1);
        d.ultimoId = Number(nuevo);
        d.productos.push({ id: nuevo, ...campos, agotado: false, nuevo: true, popular: false, fechaCreacion: Date.now() });
    });
    $('modalProducto').close();
});

/* ---------- Reseñas ---------- */
$('rPegar').addEventListener('input', e => {
    const t = e.target.value, campo = n => (t.match(new RegExp('^\\s*' + n + ':[ \\t]*(.+)$', 'im')) || [])[1];
    const texto = (t.match(/^\s*Reseña:\s*([\s\S]+)$/im) || [])[1];
    if (campo('Nombre')) $('rNombre').value = campo('Nombre').trim().slice(0, 50);
    if (/^[1-5]$/.test((campo('Estrellas') || '').trim())) $('rEstrellas').value = campo('Estrellas').trim();
    if (texto) $('rTexto').value = texto.trim().slice(0, 300);
});
alEnviar('formResena', 'errorResena', async () => {
    const r = { id: crypto.randomUUID(), estrellas: Number($('rEstrellas').value), fecha: Date.now(), nombre: $('rNombre').value.trim(), texto: $('rTexto').value.trim() };
    if (!r.nombre || !r.texto) throw new Error('Completa el nombre y la reseña.');
    await cambiar('Agregar reseña', d => { d.resenas.push(r); });
    $('modalResena').close();
});

/* ---------- Contenido de la página ---------- */
let medios = {};   // campo -> File (nuevo) o '' (quitar)
const campos = () => [...document.querySelectorAll('[data-campo]')];
function vista(caja, valor) {
    const v = caja.querySelector('.medio-vista'), campo = caja.dataset.medio;
    if (caja._url) { URL.revokeObjectURL(caja._url); caja._url = null; }
    caja.querySelector('.btn-delete').hidden = !valor;
    if (!valor) return v.replaceChildren(caja.dataset.vacio || 'Vacío');
    if (campo && tipoMedio(campo) === 'musica') return v.replaceChildren(typeof valor === 'string' ? 'MP3 publicado' : 'MP3 listo');
    if (campo === 'video' && typeof valor === 'string') return v.replaceChildren('Video publicado');
    const n = document.createElement(campo === 'video' ? 'video' : 'img');
    if (campo === 'video') n.muted = true; else n.alt = '';
    n.src = typeof valor === 'string' ? RAW + valor : (caja._url = URL.createObjectURL(valor));
    v.replaceChildren(n);
}
function pintarPagina() {
    const c = datos.contenido || {};
    medios = {};
    campos().forEach(i => { i.value = c[i.dataset.campo] || ''; });
    document.querySelectorAll('[data-medio]').forEach(m => vista(m, c[m.dataset.medio]));
}
document.querySelectorAll('[data-medio]').forEach(m => {
    const campo = m.dataset.medio, input = m.querySelector('input');
    input.addEventListener('change', async () => {
        const a = input.files[0]; input.value = '';
        if (!a) return;
        const tipo = tipoMedio(campo);
        try { if (tipo === 'video') await revisarVideo(a); else if (tipo === 'musica') await revisarMusica(a); else (await createImageBitmap(a)).close(); }
        catch (e) { return avisar(tipo !== 'imagen' ? e.message : 'No se pudo leer la imagen. Usa JPG, PNG o WebP.', true); }
        medios[campo] = a; vista(m, a);
    });
    m.querySelector('.btn-delete').addEventListener('click', () => { medios[campo] = ''; vista(m, ''); });
});
alEnviar('formPagina', 'errorPagina', async () => {
    const antes = datos.contenido || {}, cambios = {};
    campos().forEach(i => { const v = i.value.trim(); if (v !== (antes[i.dataset.campo] || '')) cambios[i.dataset.campo] = v; });
    if (cambios.instagramPost && !/^https:\/\/(www\.)?instagram\.com\/([\w.]+\/)?(p|reel)\/[\w-]+/.test(cambios.instagramPost)) throw new Error('El enlace de Instagram debe ser de una publicación o reel, por ejemplo https://www.instagram.com/p/...');
    for (const c of ['musicaNavidadYoutube', 'musicaHalloweenYoutube', 'musicaValentinYoutube', 'musicaMadreYoutube', 'musicaYoutube'])
        if (cambios[c] && !/^https?:\/\/((www|m|music)\.)?(youtu\.be\/|youtube\.com\/(watch\?([^#]*&)?v=|shorts\/|embed\/|live\/))[\w-]{11}(?![\w-])/.test(cambios[c])) throw new Error('El enlace de YouTube debe ser de un video, por ejemplo https://www.youtube.com/watch?v=...');
    for (const [campo, a] of Object.entries(medios)) {
        if (a) { const tipo = tipoMedio(campo); avisar('Subiendo ' + (tipo === 'musica' ? 'música' : tipo) + '...'); medios[campo] = cambios[campo] = typeof a === 'string' ? a : tipo !== 'imagen' ? await subirVideo(a) : await subirFoto(a, campo.startsWith('portada') ? 2000 : 1200); }
        else cambios[campo] = '';
    }
    if (!Object.keys(cambios).length) return avisar('No hay cambios que guardar.');
    await cambiar('Actualizar contenido de la página', d => { d.contenido = { ...d.contenido, ...cambios }; });
    pintarPagina();
});

/* ---------- Botones ---------- */
$('btnNuevo').addEventListener('click', () => abrirProducto(null));
$('btnNuevaResena').addEventListener('click', () => { $('formResena').reset(); $('errorResena').style.display = 'none'; $('modalResena').showModal(); });
document.querySelectorAll('[data-cerrar]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
$('buscar').addEventListener('input', pintarProductos);
function ver(cual) {
    for (const [nav, sec] of [['navProductos', 'seccionProductos'], ['navResenas', 'seccionResenas'], ['navPagina', 'formPagina']]) {
        $(nav).classList.toggle('active', nav === cual); $(sec).hidden = nav !== cual;
    }
}
['navProductos', 'navResenas', 'navPagina'].forEach(n => $(n).addEventListener('click', () => ver(n)));
$('btnRespaldo').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' }));
    a.download = 'temira-respaldo-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('linkLlave').href = 'https://github.com/settings/personal-access-tokens/new?name=Panel+TEMIRA&description=Editar+la+tienda+TEMIRA&target_name=fabriUSHF&expires_in=365&contents=write';

mostrarLogin();
