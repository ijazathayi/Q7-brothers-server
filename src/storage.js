// Persistent image storage on Supabase Storage.
// Free hosts wipe the local disk when the server restarts, so uploaded images must
// live in Supabase Storage. Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.

const BUCKET = 'q7-uploads';

function config() {
  return {
    url: String(process.env.SUPABASE_URL || '').replace(/\/+$/, ''),
    key: String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  };
}

export function isStorageConfigured() {
  const { url, key } = config();
  return Boolean(url && key);
}

function headers(extra = {}) {
  const { key } = config();
  return { apikey: key, Authorization: `Bearer ${key}`, ...extra };
}

let bucketReady = false;

async function ensureBucket() {
  if (bucketReady) return;
  const { url } = config();
  const check = await fetch(`${url}/storage/v1/bucket/${BUCKET}`, { headers: headers() });
  if (check.ok) {
    bucketReady = true;
    return;
  }
  const create = await fetch(`${url}/storage/v1/bucket`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true, file_size_limit: 6291456 })
  });
  if (!create.ok && create.status !== 409) {
    const text = await create.text().catch(() => '');
    throw new Error(`Could not create the image bucket (${create.status}): ${text.slice(0, 200)}`);
  }
  bucketReady = true;
}

// Save one image and return its public URL.
export async function storeImageBuffer(buffer, filename, contentType = 'application/octet-stream') {
  const { url } = config();
  await ensureBucket();
  const objectUrl = `${url}/storage/v1/object/${BUCKET}/${encodeURIComponent(filename)}`;
  const res = await fetch(objectUrl, {
    method: 'POST',
    headers: headers({ 'Content-Type': contentType, 'x-upsert': 'true' }),
    body: buffer
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Image storage upload failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return `${url}/storage/v1/object/public/${BUCKET}/${encodeURIComponent(filename)}`;
}
