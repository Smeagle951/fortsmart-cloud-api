import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveGeeSceneIdentity } from './geeSceneIdentity.js';

const legacyId = 'ac4ea76b-fd0b-419a-b08d-7ac4cfd98f14';
const asset = 'COPERNICUS/S2_SR_HARMONIZED/20261113T134731_20261113T134727_T21LYD';

function catalog(ids, error = null) {
  const calls = [];
  const collection = {
    filterBounds(value) { calls.push(['bounds', value]); return this; },
    filterDate(...args) { calls.push(['dates', ...args]); return this; },
    sort(value) { calls.push(['sort', value]); return this; },
    limit(value) { calls.push(['limit', value]); return this; },
    aggregate_array(value) {
      calls.push(['aggregate', value]);
      return { getInfo: (callback) => callback(ids, error) };
    },
  };
  return {
    calls,
    gee: { ImageCollection: (dataset) => {
      calls.push(['dataset', dataset]); return collection;
    } },
  };
}

test('UUID do incidente é resolvido no GEE somente na data e geometria selecionadas', async () => {
  const { gee, calls } = catalog([asset]);
  const geometry = { polygon: 'selected-plot' };
  const result = await resolveGeeSceneIdentity(gee, {
    sceneId: legacyId, imageDate: '2026-11-13', geometry,
  });
  assert.equal(result.sceneId, asset);
  assert.equal(result.requestedSceneId, legacyId);
  assert.equal(result.resolution, 'legacy_id_same_day_catalog');
  assert.deepEqual(calls, [
    ['dataset', 'COPERNICUS/S2_SR_HARMONIZED'], ['bounds', geometry],
    ['dates', '2026-11-13', '2026-11-14'], ['sort', 'CLOUDY_PIXEL_PERCENTAGE'],
    ['limit', 1], ['aggregate', 'system:id'],
  ]);
});

test('asset GEE canônico permanece intacto sem nova busca', async () => {
  const result = await resolveGeeSceneIdentity({}, { sceneId: asset });
  assert.equal(result.sceneId, asset);
  assert.equal(result.resolution, 'asset_id');
});

test('UUID sem data válida falha antes de consulta, sem trocar data silenciosamente', async () => {
  for (const imageDate of [undefined, '2026-02-30', 'invalid']) {
    await assert.rejects(resolveGeeSceneIdentity({}, {
      sceneId: legacyId, imageDate,
    }), { code: 'invalid_image_date', status: 422 });
  }
});

test('dia sem cena falha explicitamente sem lookback ou Copernicus', async () => {
  const { gee } = catalog([]);
  await assert.rejects(resolveGeeSceneIdentity(gee, {
    sceneId: legacyId, imageDate: '2026-11-13', geometry: {},
  }), { code: 'empty_scenes', status: 404 });
});

test('erro de autorização do GEE é preservado', async () => {
  const error = Object.assign(new Error('Permission denied'), { status: 403 });
  const { gee } = catalog(null, error);
  await assert.rejects(resolveGeeSceneIdentity(gee, {
    sceneId: legacyId, imageDate: '2026-11-13', geometry: {},
  }), (caught) => caught === error);
});
