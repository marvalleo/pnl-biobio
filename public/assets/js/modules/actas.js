/**
 * Actas de asambleas: lógica compartida por forja-actas.html y admin-actas.html.
 * El permiso lo impone la RLS (tabla assembly_minutes y bucket privado actas).
 */

export const BUCKET = 'actas';
export const TABLE = 'assembly_minutes';
export const MAX_BYTES = 20 * 1024 * 1024;
export const SIGNED_URL_SECONDS = 60;

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** '2026-11-15' -> '15 nov 2026'. No usa Date: en Chile correría la fecha un día. */
export function formatMeetingDate(iso) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return match ? `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]} ${match[1]}` : '';
}

const yearOf = (item) => item.meeting_date.slice(0, 4);

export function yearsOf(items) {
    return [...new Set(items.map(yearOf))].sort().reverse();
}

export function filterByYear(items, year) {
    return year ? items.filter((item) => yearOf(item) === year) : items;
}

/** Devuelve un mensaje de error, o null si el archivo sirve. */
export async function validatePdf(file) {
    if (!file) return 'Selecciona el archivo PDF del acta.';
    if (file.size === 0) return 'El archivo está vacío.';
    if (file.size > MAX_BYTES) return 'El archivo supera el máximo de 20 MB.';
    const signature = await file.slice(0, 5).text();
    return signature === '%PDF-' ? null : 'El archivo no es un PDF válido.';
}

/** Abre el PDF con un enlace firmado de corta duración. */
export async function openMinute(client, filePath) {
    // La pestaña se abre antes de esperar la red: después, el navegador la bloquearía.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
        const { data, error } = await client.storage.from(BUCKET).createSignedUrl(filePath, SIGNED_URL_SECONDS);
        if (error) throw error;
        if (tab) tab.location.replace(data.signedUrl);
        else window.location.assign(data.signedUrl);
    } catch (err) {
        if (tab) tab.close();
        throw err;
    }
}

async function uploadPdf(client, file) {
    const path = `${crypto.randomUUID()}.pdf`;
    // El tipo se fija aquí porque algunos sistemas entregan el archivo sin tipo.
    const body = new Blob([file], { type: 'application/pdf' });
    // Sin caché, para que el documento no siga disponible al vencer el enlace.
    const { error } = await client.storage.from(BUCKET).upload(path, body, { cacheControl: '0' });
    if (error) throw error;
    return path;
}

async function removeFile(client, path) {
    const { data, error } = await client.storage.from(BUCKET).remove([path]);
    return !error && data.length > 0;
}

/**
 * Tras un error al guardar la fila, comprueba si igual quedó guardada (respuesta perdida).
 * Solo borra el archivo nuevo si consta que ningún acta lo usa.
 * @returns {Promise<boolean>} true si la fila quedó guardada.
 */
async function wasSavedOrCleanUp(client, path) {
    const { data, error } = await client.from(TABLE).select('id').eq('file_path', path);
    if (error) return false;
    if (data.length > 0) return true;
    await removeFile(client, path);
    return false;
}

export async function createMinute(client, fields, file) {
    const path = await uploadPdf(client, file);
    const { error } = await client.from(TABLE).insert({ ...fields, file_path: path });
    if (error && !(await wasSavedOrCleanUp(client, path))) throw error;
}

async function updateRow(client, id, fields) {
    const payload = { ...fields, updated_at: new Date().toISOString() };
    const { data, error } = await client.from(TABLE).update(payload).eq('id', id).select('id');
    // La RLS no devuelve error cuando descarta la fila: hay que contar.
    return error || (data.length === 0 ? new Error('El acta ya no existe o no tienes permiso.') : null);
}

/** @returns {Promise<{oldFileRemoved: boolean}>} false si el PDF reemplazado quedó en el almacenamiento. */
export async function updateMinute(client, minute, fields, file) {
    if (!file) {
        const error = await updateRow(client, minute.id, fields);
        if (error) throw error;
        return { oldFileRemoved: true };
    }
    const path = await uploadPdf(client, file);
    const error = await updateRow(client, minute.id, { ...fields, file_path: path });
    if (error && !(await wasSavedOrCleanUp(client, path))) throw error;
    return { oldFileRemoved: await removeFile(client, minute.file_path) };
}

/** @returns {Promise<{fileRemoved: boolean}>} false si el PDF quedó en el almacenamiento, sin acceso para militantes. */
export async function deleteMinute(client, minute) {
    const { data, error } = await client.from(TABLE).delete().eq('id', minute.id).select('id');
    if (error) throw error;
    if (data.length === 0) throw new Error('El acta ya no existe o no tienes permiso.');
    return { fileRemoved: await removeFile(client, minute.file_path) };
}
