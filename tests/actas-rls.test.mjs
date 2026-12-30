import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Ejecuta la migración real en un Postgres en memoria. `auth` y `storage` son
// versiones mínimas: Storage de Supabase (límites, enlaces firmados) no se prueba aquí.
const MIGRATION = new URL('../supabase/migrations/20261230_assembly_minutes.sql', import.meta.url);

const SETUP = `
create role anon; create role authenticated;
create schema auth; create schema storage;
grant usage on schema auth, storage, public to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant execute on functions to anon, authenticated;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true),'')::uuid $$;
create table public.profiles(id uuid primary key default gen_random_uuid(), auth_id uuid, role text, membership_status text not null default 'activo');
alter table public.profiles enable row level security;
create function public.is_super_admin() returns boolean language sql security definer set search_path to 'public' as $$ select exists(select 1 from public.profiles where auth_id=auth.uid() and role='super_admin') $$;
create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
grant all on storage.objects to anon, authenticated;
insert into public.profiles(auth_id,role,membership_status) values
('00000000-0000-0000-0000-000000000001','super_admin','activo'),
('00000000-0000-0000-0000-000000000002','militante','activo'),
('00000000-0000-0000-0000-000000000003','militante','suspendido'),
('00000000-0000-0000-0000-000000000004','admin_forja','activo');
`;

const ADMIN = ['authenticated', 1];
const ACTIVE = ['authenticated', 2];
const SUSPENDED = ['authenticated', 3];
const OTHER_ADMIN = ['authenticated', 4];
const NO_PROFILE = ['authenticated', 9];
const ANON = ['anon', null];

const db = new PGlite();
test.before(async () => {
    const migration = await readFile(MIGRATION, 'utf8');
    await db.exec(SETUP);
    await db.exec(migration);
    await db.exec(migration); // debe poder repetirse
    await db.exec(`
        insert into public.assembly_minutes(title, meeting_date, file_path, is_published) values
            ('Publicada', '2026-11-15', 'pub.pdf', true), ('Borrador', '2026-12-01', 'dra.pdf', false);
        insert into storage.objects(bucket_id, name) values
            ('actas', 'pub.pdf'), ('actas', 'dra.pdf'), ('actas', 'suelto.pdf'), ('multimedia', 'pub.pdf');`);
});
test.after(() => db.close());

/** Ejecuta como ese usuario y deshace los cambios, para que los casos sean independientes. */
async function as([role, n], sql) {
    let rows;
    await db.transaction(async tx => {
        await tx.exec(`set local role ${role}; set local app.uid = '${n ? `00000000-0000-0000-0000-00000000000${n}` : ''}'`);
        rows = (await tx.query(sql)).rows;
        await tx.rollback();
    });
    return rows;
}

const minutes = async who => (await as(who, 'select file_path from public.assembly_minutes order by 1')).map(r => r.file_path);
const files = async who => (await as(who, `select bucket_id || '/' || name as f from storage.objects order by 1`)).map(r => r.f);

const INSERT_ROW = `insert into public.assembly_minutes(title, meeting_date, file_path) values ('t', '2026-01-01', 'n.pdf') returning id`;
const INSERT_FILE = `insert into storage.objects(bucket_id, name) values ('actas', 'n.pdf') returning id`;
const UPDATE_ROWS = `update public.assembly_minutes set is_published = true returning id`;
const DELETE_ROWS = 'delete from public.assembly_minutes returning id';
const DELETE_FILES = 'delete from storage.objects returning id';

test('super_admin lee todas las actas y sus archivos, solo del bucket actas', async () => {
    assert.deepEqual(await minutes(ADMIN), ['dra.pdf', 'pub.pdf']);
    assert.deepEqual(await files(ADMIN), ['actas/dra.pdf', 'actas/pub.pdf', 'actas/suelto.pdf']);
});

test('super_admin crea, edita y elimina', async () => {
    assert.equal((await as(ADMIN, INSERT_ROW)).length, 1);
    assert.equal((await as(ADMIN, INSERT_FILE)).length, 1);
    assert.equal((await as(ADMIN, UPDATE_ROWS)).length, 2);
    assert.equal((await as(ADMIN, DELETE_ROWS)).length, 2);
    assert.equal((await as(ADMIN, DELETE_FILES)).length, 3);
});

for (const [name, who] of [['militante activo', ACTIVE], ['admin de otro modulo', OTHER_ADMIN]]) {
    test(`${name} lee solo la fila y el archivo publicados`, async () => {
        assert.deepEqual(await minutes(who), ['pub.pdf']);
        assert.deepEqual(await files(who), ['actas/pub.pdf']);
    });
}

for (const [name, who] of [['suspendido', SUSPENDED], ['usuario sin perfil', NO_PROFILE]]) {
    test(`${name} no lee filas ni archivos`, async () => {
        assert.deepEqual(await minutes(who), []);
        assert.deepEqual(await files(who), []);
    });
}

test('anon no accede a la tabla, los archivos ni la funcion', async () => {
    for (const sql of ['select 1 from public.assembly_minutes', INSERT_ROW, UPDATE_ROWS, DELETE_ROWS, 'select public.is_active_member()']) {
        await assert.rejects(as(ANON, sql), /permission denied/, sql);
    }
    assert.deepEqual(await files(ANON), []);
    await assert.rejects(as(ANON, INSERT_FILE), /row-level security/);
    assert.equal((await as(ANON, DELETE_FILES)).length, 0);
});

for (const [name, who] of [['activo', ACTIVE], ['suspendido', SUSPENDED], ['admin de otro modulo', OTHER_ADMIN]]) {
    test(`${name} no puede escribir`, async () => {
        await assert.rejects(as(who, INSERT_ROW), /row-level security/);
        await assert.rejects(as(who, INSERT_FILE), /row-level security/);
        for (const sql of [UPDATE_ROWS, DELETE_ROWS, DELETE_FILES]) assert.equal((await as(who, sql)).length, 0, sql);
    });
}

test('is_active_member distingue activo de suspendido', async () => {
    assert.deepEqual(await as(ACTIVE, 'select public.is_active_member() as ok'), [{ ok: true }]);
    assert.deepEqual(await as(SUSPENDED, 'select public.is_active_member() as ok'), [{ ok: false }]);
});

test('el bucket es privado, solo PDF y de hasta 20 MB', async () => {
    const { rows } = await db.query(`select public, file_size_limit::int as size, allowed_mime_types as types from storage.buckets where id = 'actas'`);
    assert.deepEqual(rows, [{ public: false, size: 20971520, types: ['application/pdf'] }]);
});
