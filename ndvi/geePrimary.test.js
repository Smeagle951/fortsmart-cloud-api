import test from 'node:test';
import assert from 'node:assert/strict';
import SoilSamplingNdviService from './soilSamplingNdvi.service.js';
import { NdviImageryJobStore } from './ndviImageryJobs.js';
import { getNdviProviderStatus } from './ndviEnv.js';

test('prévia rápida sem provider explícito usa GEE pronto antes do Copernicus', async () => {
  const service = new SoilSamplingNdviService({
    repository: {}, catalogClient: {}, authClient: {},
    geeClient: { generateLayerPackage: async () => { throw sentinel; } },
    processClient: { generateLayerPackage: () => assert.fail('Copernicus não deve iniciar antes do GEE') },
  });
  const sentinel = Object.assign(new Error('stop after GEE selection'), { status: 403 });
  service._geeReady = () => true;
  service._tryEnsureSchema = async () => false;
  service._readCachedPackageLayers = async () => ({ layersByMode: {}, statusesByMode: {} });
  await assert.rejects(service.generateLayerPackage({
    farmId: 'farm', plotId: 'plot', sceneId: 'scene', imageDate: '2026-11-13',
    polygon: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
    modes: ['ndvi_absolute'], resolutionKind: 'fastPreview',
  }), (error) => error === sentinel);
});

test('configuração GEE principal habilita geração simples e pacotes', () => {
  const values = {
    NDVI_PROVIDER: 'gee', NDVI_PACKAGE_PROVIDER: 'gee', GEE_ALLOW_USAGE: 'true',
    GEE_ENABLED: 'true', GEE_CLIENT_EMAIL: 'test@example.test', GEE_PRIVATE_KEY: 'test-only',
  };
  const original = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, values);
    const status = getNdviProviderStatus();
    assert.equal(status.active_provider, 'google_earth_engine');
    assert.equal(status.gee_primary, true);
    assert.equal(status.gee_package_preferred, true);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('job preserva mensagem GEE recebida como string no resultado autenticado', async () => {
  const store = new NdviImageryJobStore({
    service: { generateLayerPackage: async () => { throw 'Image.load: asset not found'; } },
    schedule: () => {},
  });
  const { job } = store.create({ farmId: 'farm', plotId: 'plot', sceneId: 'scene' });
  await store._run(store.jobs.get(job.jobId));
  const result = store.get(job.jobId);
  assert.equal(result.status, 'FAILED');
  assert.equal(result.error.message, 'Image.load: asset not found');
  assert.equal(result.error.retryable, false);
});
