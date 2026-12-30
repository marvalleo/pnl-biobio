/**
 * Actas de asambleas: lógica compartida por forja-actas.html y admin-actas.html.
 * El permiso lo impone la RLS (tabla assembly_minutes y bucket privado actas).
 */

export const BUCKET = 'actas';
export const TABLE = 'assembly_minutes';
export const MAX_BYTES = 20 * 1024 * 1024;
export const SIGNED_URL_SECONDS = 60;

const GONE_MESSAGE = 'El acta ya no existe o no tienes permiso.';

/** Error cuyo mensaje se puede mostrar tal cual a la persona usuaria. */
export class MinuteError extends Error {}

/** No se sabe si el acta quedó guardada. */
export class UnconfirmedSaveError extends MinuteError {
    constructor() {
        super('No pudimos confirmar si el acta se guardó. Cierra este formulario y revisa la lista antes de reintentar.');
    }
}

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

/** La base respondió con un rechazo. Sin código, la respuesta se perdió y no se sabe si guardó. */
const wasRejected = (error) => error instanceof MinuteError || Boolean(error.code);

/**
 * Resuelve un error al guardar la fila que apunta al archivo recién subido. Vuelve sin
 * lanzar solo si consta que la fila quedó guardada. Borra el archivo solo si consta que no:
 * ante la duda lo conserva, para no dejar un acta sin PDF.
 */
async function settleFailedSave(client, path, error) {
    if (wasRejected(error)) {
        await removeFile(client, path);
        throw error;
    }
    const { data } = await client.from(TABLE).select('id').eq('file_path', path);
    if (!data?.length) throw new UnconfirmedSaveError();
}

export async function createMinute(client, fields, file) {
    const path = await uploadPdf(client, file);
    const { error } = await client.from(TABLE).insert({ ...fields, file_path: path });
    if (error) await settleFailedSave(client, path, error);
}

async function updateRow(client, id, fields) {
    const payload = { ...fields, updated_at: new Date().toISOString() };
    const { data, error } = await client.from(TABLE).update(payload).eq('id', id).select('id');
    // La RLS no devuelve error cuando descarta la fila: hay que contar.
    return error || (data.length === 0 ? new MinuteError(GONE_MESSAGE) : null);
}

/** @returns {Promise<{oldFileRemoved: boolean}>} false si el PDF reemplazado quedó en el almacenamiento. */
export async function updateMinute(client, minute, fields, file) {
    if (!file) {
        const error = await updateRow(client, minute.id, fields);
        if (error) throw wasRejected(error) ? error : new UnconfirmedSaveError();
        return { oldFileRemoved: true };
    }
    const path = await uploadPdf(client, file);
    const error = await updateRow(client, minute.id, { ...fields, file_path: path });
    if (error) await settleFailedSave(client, path, error);
    return { oldFileRemoved: await removeFile(client, minute.file_path) };
}

/** @returns {Promise<{fileRemoved: boolean}>} false si el PDF quedó en el almacenamiento, sin acceso para militantes. */
export async function deleteMinute(client, minute) {
    const { data, error } = await client.from(TABLE).delete().eq('id', minute.id).select('id, file_path');
    if (error) throw error;
    if (data.length === 0) throw new MinuteError(GONE_MESSAGE);
    // La ruta sale de la fila borrada: la lista en pantalla puede estar desactualizada.
    return { fileRemoved: await removeFile(client, data[0].file_path) };
}
