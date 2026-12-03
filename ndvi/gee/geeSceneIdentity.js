const DATASET = 'COPERNICUS/S2_SR_HARMONIZED';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function sceneError(message, code, status = 422) {
  return Object.assign(new Error(message), { code, status });
}

// IDs históricos do catálogo não são assets GEE. Reconsulta somente o dia
// selecionado, usando o mesmo critério (menor nuvem) do catálogo do app.
// Nunca aplica lookback/composição nem entrega UUID a ee.Image.
export async function resolveGeeSceneIdentity(gee, { sceneId, imageDate, geometry }) {
  const requestedSceneId = String(sceneId || '').trim();
  if (!UUID.test(requestedSceneId)) {
    return { sceneId: requestedSceneId, requestedSceneId, resolution: 'asset_id' };
  }
  const date = String(imageDate || '').slice(0, 10);
  const start = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== date) {
    throw sceneError('Cena histórica exige data de aquisição válida.', 'invalid_image_date');
  }
  const end = new Date(start.getTime() + 86400000).toISOString().slice(0, 10);
  const candidates = gee.ImageCollection(DATASET)
    .filterBounds(geometry)
    .filterDate(date, end)
    .sort('CLOUDY_PIXEL_PERCENTAGE')
    .limit(1);
  const ids = await new Promise((resolve, reject) => {
    candidates.aggregate_array('system:id').getInfo((value, error) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
  const resolved = ids?.[0];
  if (typeof resolved !== 'string' || !resolved.startsWith(`${DATASET}/`)) {
    throw sceneError('Nenhuma cena GEE encontrada na data selecionada. Atualize o catálogo.', 'empty_scenes', 404);
  }
  console.info('[NDVI_GEE_SCENE_RESOLVED]', {
    requestedSceneId, sceneId: resolved, acquisitionDate: date,
    resolution: 'legacy_id_same_day_catalog',
  });
  return { sceneId: resolved, requestedSceneId, resolution: 'legacy_id_same_day_catalog' };
}
