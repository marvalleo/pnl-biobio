import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MAX_BYTES, SIGNED_URL_SECONDS, formatMeetingDate, yearsOf, filterByYear, validatePdf,
    openMinute, createMinute, updateMinute, deleteMinute, MinuteError, UnconfirmedSaveError
} from '../public/assets/js/modules/actas.js';

const pdf = (body = '%PDF-1.7 contenido') => new Blob([body]);
const FIELDS = { title: 'Asamblea', meeting_date: '2026-11-15', description: null, is_published: true };

// Con `code` respondió la base; sin él, la respuesta se perdió y el resultado es incierto.
const REJECTED = { message: 'denegado', code: '42501' };
const LOST = { message: 'TypeError: Failed to fetch', code: '' };

/**
 * Cliente Supabase en memoria. `fail` indica qué operaciones fallan:
 * 'rejected' (la base rechaza), 'lost' (no llegó) o 'lost-after' (se guardó, sin respuesta).
 */
function fakeClient({ rows = [], files = [], fail = {} } = {}) {
    const state = { rows: [...rows], files: new Set(files), signed: [], uploads: [] };
    const from = () => {
        let op = 'select', payload, filter = () => true;
        const run = () => {
            const matched = state.rows.filter(filter);
            const mode = fail[op];
            if (mode === 'rejected') return { data: null, error: REJECTED };
            if (mode === 'lost') return { data: null, error: LOST };
            if (op === 'insert') state.rows.push({ id: 'new', ...payload });
            if (op === 'update') matched.forEach(r => Object.assign(r, payload));
            if (op === 'delete') state.rows = state.rows.filter(r => !filter(r));
            if (mode === 'lost-after') return { data: null, error: LOST };
            return { data: matched, error: null };
        };
        const query = {
            select: () => query,
            insert: p => { op = 'insert'; payload = p; return query; },
            update: p => { op = 'update'; payload = p; return query; },
            delete: () => { op = 'delete'; return query; },
            eq: (key, value) => { filter = r => r[key] === value; return query; },
            then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject)
        };
        return query;
    };
    const bucket = {
        upload: async (path, body, options) => {
            if (fail.upload) return { data: null, error: { message: 'red' } };
            state.files.add(path);
            state.uploads.push({ path, body, options });
            return { data: { path }, error: null };
        },
        remove: async paths => {
            if (fail.remove) return { data: null, error: { message: 'red' } };
            const data = paths.filter(p => state.files.delete(p)).map(name => ({ name }));
            return { data, error: null };
        },
        createSignedUrl: async (path, seconds) => {
            state.signed.push([path, seconds]);
            return fail.sign ? { data: null, error: { message: 'no' } } : { data: { signedUrl: 'https://x/' + path }, error: null };
        }
    };
    return { state, from, storage: { from: () => bucket } };
}

const everyRowHasFile = state => state.rows.every(r => state.files.has(r.file_path));
const oldMinute = () => ({ id: '1', ...FIELDS, file_path: 'old.pdf' });

test('formatMeetingDate no se corre de dia en la zona horaria de Chile', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'America/Santiago';
    try {
        assert.equal(formatMeetingDate('2026-11-15'), '15 nov 2026');
        assert.equal(formatMeetingDate('2026-01-01'), '1 ene 2026');
        assert.equal(formatMeetingDate(null), '');
    } finally {
        if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
    }
});

test('yearsOf y filterByYear', () => {
    const items = ['2024-03-01', '2026-11-15', '2026-01-02'].map(meeting_date => ({ meeting_date }));
    assert.deepEqual(yearsOf(items), ['2026', '2024']);
    assert.equal(filterByYear(items, '2026').length, 2);
    assert.equal(filterByYear(items, '').length, 3);
});

test('validatePdf acepta un PDF y rechaza vacio, falso y muy grande', async () => {
    assert.equal(await validatePdf(pdf()), null);
    assert.match(await validatePdf(null), /Selecciona/);
    assert.match(await validatePdf(new Blob([])), /vacío/);
    assert.match(await validatePdf(new Blob(['PK word renombrado'])), /no es un PDF/);
    assert.match(await validatePdf({ size: MAX_BYTES + 1 }), /20 MB/);
    assert.equal(await validatePdf({ size: MAX_BYTES, slice: (a, b) => pdf().slice(a, b) }), null);
});

test('createMinute sube el PDF y crea la fila', async () => {
    const client = fakeClient();
    await createMinute(client, FIELDS, pdf());
    assert.equal(client.state.rows.length, 1);
    assert.ok(everyRowHasFile(client.state));
    assert.equal(client.state.uploads[0].body.type, 'application/pdf');
});

test('createMinute: si falla la subida no crea la fila', async () => {
    const client = fakeClient({ fail: { upload: true } });
    await assert.rejects(createMinute(client, FIELDS, pdf()));
    assert.equal(client.state.rows.length, 0);
});

test('createMinute: si la base rechaza la fila borra el archivo subido', async () => {
    const client = fakeClient({ fail: { insert: 'rejected' } });
    await assert.rejects(createMinute(client, FIELDS, pdf()), err => !(err instanceof UnconfirmedSaveError));
    assert.equal(client.state.files.size, 0);
});

test('createMinute: si se pierde la respuesta pero la fila existe, termina bien', async () => {
    const client = fakeClient({ fail: { insert: 'lost-after' } });
    await createMinute(client, FIELDS, pdf());
    assert.equal(client.state.rows.length, 1);
    assert.ok(everyRowHasFile(client.state));
});

test('createMinute: sin respuesta ni confirmacion conserva el archivo', async () => {
    for (const fail of [{ insert: 'lost' }, { insert: 'lost-after', select: 'lost' }]) {
        const client = fakeClient({ fail });
        await assert.rejects(createMinute(client, FIELDS, pdf()), UnconfirmedSaveError);
        assert.equal(client.state.files.size, 1);
        assert.ok(everyRowHasFile(client.state));
    }
});

test('updateMinute sin PDF nuevo conserva el archivo', async () => {
    const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'] });
    assert.deepEqual(await updateMinute(client, oldMinute(), { ...FIELDS, title: 'Otro' }, null), { oldFileRemoved: true });
    assert.equal(client.state.rows[0].title, 'Otro');
    assert.deepEqual([...client.state.files], ['old.pdf']);
});

test('updateMinute reemplaza el PDF y borra el anterior', async () => {
    const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'] });
    assert.deepEqual(await updateMinute(client, oldMinute(), FIELDS, pdf()), { oldFileRemoved: true });
    assert.equal(client.state.files.has('old.pdf'), false);
    assert.equal(client.state.files.size, 1);
    assert.ok(everyRowHasFile(client.state));
});

test('updateMinute: si la base rechaza queda el PDF anterior y se limpia el nuevo', async () => {
    const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'], fail: { update: 'rejected' } });
    await assert.rejects(updateMinute(client, oldMinute(), FIELDS, pdf()), err => !(err instanceof UnconfirmedSaveError));
    assert.deepEqual([...client.state.files], ['old.pdf']);
});

test('updateMinute guardado con respuesta perdida conserva el archivo nuevo', async () => {
    const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'], fail: { update: 'lost-after' } });
    assert.deepEqual(await updateMinute(client, oldMinute(), FIELDS, pdf()), { oldFileRemoved: true });
    assert.notEqual(client.state.rows[0].file_path, 'old.pdf');
    assert.ok(everyRowHasFile(client.state));
});

test('updateMinute: si falla y la confirmacion tambien falla, conserva ambos archivos', async () => {
    for (const update of ['lost', 'lost-after']) {
        const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'], fail: { update, select: 'lost' } });
        await assert.rejects(updateMinute(client, oldMinute(), FIELDS, pdf()), UnconfirmedSaveError);
        assert.equal(client.state.files.size, 2);
        assert.ok(everyRowHasFile(client.state));
    }
});

test('updateMinute sin PDF nuevo y sin respuesta avisa que no esta confirmado', async () => {
    const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'], fail: { update: 'lost' } });
    await assert.rejects(updateMinute(client, oldMinute(), FIELDS, null), UnconfirmedSaveError);
    assert.deepEqual([...client.state.files], ['old.pdf']);
});

test('updateMinute y deleteMinute fallan con mensaje propio si no afectan ninguna fila', async () => {
    const client = fakeClient({ files: ['old.pdf'] });
    const gone = err => err instanceof MinuteError && err.message === 'El acta ya no existe o no tienes permiso.';
    await assert.rejects(updateMinute(client, oldMinute(), FIELDS, pdf()), gone);
    await assert.rejects(deleteMinute(client, oldMinute()), gone);
    assert.deepEqual([...client.state.files], ['old.pdf']);
});

test('deleteMinute borra el archivo que tenia la fila, no el de la lista desactualizada', async () => {
    const client = fakeClient({ rows: [{ ...oldMinute(), file_path: 'actual.pdf' }], files: ['actual.pdf'] });
    assert.deepEqual(await deleteMinute(client, oldMinute()), { fileRemoved: true });
    assert.equal(client.state.files.size, 0);
});

test('deleteMinute borra fila y archivo', async () => {
    const client = fakeClient({ rows: [oldMinute()], files: ['old.pdf'] });
    assert.deepEqual(await deleteMinute(client, oldMinute()), { fileRemoved: true });
    assert.equal(client.state.rows.length + client.state.files.size, 0);
});

test('deleteMinute: si falla la fila no toca el archivo; si falla el archivo lo informa', async () => {
    const a = fakeClient({ rows: [oldMinute()], files: ['old.pdf'], fail: { delete: 'rejected' } });
    await assert.rejects(deleteMinute(a, oldMinute()));
    assert.ok(everyRowHasFile(a.state) && a.state.rows.length === 1);
    const b = fakeClient({ rows: [oldMinute()], files: ['old.pdf'], fail: { remove: true } });
    assert.deepEqual(await deleteMinute(b, oldMinute()), { fileRemoved: false });
});

function fakeWindow(t, blocked) {
    const log = [];
    const tab = { closed: false, opener: {}, location: { replace: url => log.push('tab ' + url) }, close: () => log.push('close') };
    globalThis.window = {
        open: () => { log.push('open'); return blocked ? null : tab; },
        location: { assign: url => log.push('same ' + url) }
    };
    t.after(() => { delete globalThis.window; });
    return { log, tab };
}

test('openMinute abre la pestana antes de pedir el enlace', async t => {
    const { log, tab } = fakeWindow(t, false);
    const client = fakeClient();
    const pending = openMinute(client, 'a.pdf');
    assert.deepEqual(log, ['open']);
    await pending;
    assert.deepEqual(log, ['open', 'tab https://x/a.pdf']);
    assert.equal(tab.opener, null);
    assert.deepEqual(client.state.signed, [['a.pdf', SIGNED_URL_SECONDS]]);
    assert.equal(SIGNED_URL_SECONDS, 60);
});

test('openMinute con ventanas emergentes bloqueadas usa la misma pestana', async t => {
    const { log } = fakeWindow(t, true);
    await openMinute(fakeClient(), 'a.pdf');
    assert.deepEqual(log, ['open', 'same https://x/a.pdf']);
});

test('openMinute cierra la pestana y lanza si no hay enlace', async t => {
    const { log } = fakeWindow(t, false);
    await assert.rejects(openMinute(fakeClient({ fail: { sign: true } }), 'a.pdf'));
    assert.deepEqual(log, ['open', 'close']);
});
