import { storeNdviPreviewPng } from '../ndviPreviewStorage.js';
import { NDVI_ENGINE_VERSION } from '../sentinelNdviReliability.js';
import { validateRasterResult } from '../validateRasterResult.js';
import { PNG } from 'pngjs';
import { colorBucketsFromRgbaPixels } from '../ndviColormap.js';
import { resolveGeeSceneIdentity } from './geeSceneIdentity.js';

const DATASET = 'COPERNICUS/S2_SR_HARMONIZED';
const CLOUD_SCORE_PLUS = 'GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED';
const DEFAULT_MAX_CLOUD = 35;
const GEE_RENDER_SCALE_M = 10;
const GEE_SWIR_SCALE_M = 20;
const DEFAULT_THUMB_SIZE = 2048;
const DEFAULT_INNER_BUFFER_M = 10;
const DEFAULT_SMOOTHING_RADIUS_PX = 1;
const MINIMUM_CLOUD_SCORE_CDF = Number(process.env.GEE_MIN_CS_CDF || 0.65);
const MASK_VERSION = 'scl_csplus_v1';
const CLOUD_MASK_VERSION = 'cloud_score_plus_v1';
const ALGORITHM_VERSION = 'spectral_objective_v2_contrast_p2_p98';
const CLASSIFICATION_VERSION = 'post_harvest_v0.1';
const REFLECTANCE_SCALE = 0.0001;

const VISUAL_MODES = Object.freeze({
  NDVI_ABSOLUTE: 'ndvi_absolute',
  NDVI_CONTRAST: 'ndvi_contrast',
  NDVI_RELATIVE: 'ndvi_relative',
  AGRONOMIC_CLASSES: 'agronomic_classes',
  NDRE: 'ndre',
  SAVI: 'savi',
  BSI_SOIL: 'bsi_soil',
  NDMI_WATER_STRESS: 'ndmi_water_stress',
  POST_HARVEST_COVER: 'post_harvest_cover',
  SENESCENCE_DESICCATION: 'senescence_desiccation',
  NBR2: 'nbr2',
});

/** SENESCENCE_CLASS: 1 ativo / 2 senescendo / 3 dessecado/seco. */
const SENESCENCE_CLASS_PALETTE = ['2E7D32', 'F9A825', '8D6E63'];
const SENESCENCE_CLASS_META = Object.freeze({
  0: { id: 'unknown', label: 'Inconclusivo', countsInValidArea: true },
  1: { id: 'activeCanopy', label: 'Dossel ativo', countsInValidArea: true },
  2: { id: 'senescing', label: 'Senescência', countsInValidArea: true },
  3: { id: 'desiccatedDry', label: 'Dessecado / seco', countsInValidArea: true },
});

const NDVI_AGRONOMIC_PALETTE = [
  '8B0000',
  'D73027',
  'F46D43',
  'FDAE61',
  'FEE08B',
  'D9EF8B',
  'A6D96A',
  '66BD63',
  '1A9850',
  '006837',
];
/** BSI: baixo = vegetação (verde), alto = solo exposto (marrom). Nunca inverter. */
const SOIL_PALETTE = ['2E7D32', '8BC34A', 'F9A825', '8D6E63'];
const WATER_STRESS_PALETTE = ['8D1B1B', 'E65100', 'F9A825', '66BB6A', '81D4FA', '0D47A1'];
/** Paleta categórica pós-colheita — verde só para vegetação residual (classe 1). */
const POST_HARVEST_PALETTE = [
  '8E8E8E', // 0 unknown
  '2E7D32', // 1 green residual
  'C8A96B', // 2 dry residue
  '8A7B55', // 3 wet residue
  'B56A3A', // 4 bare dry soil
  '6F6257', // 5 bare wet soil
  '2D78B7', // 6 water
  'D9D9D9', // 7 masked
];

const POST_HARVEST_THRESHOLDS = Object.freeze({
  greenResidualNdviMin: 0.35,
  greenResidualSaviMin: 0.25,
  bareSoilNdviMax: 0.22,
  bareSoilBsiMin: 0.05,
  dryResidueNdviMax: 0.32,
  dryResidueNdreMax: 0.15,
  dryResidueBsiMax: 0.15,
  wetSurfaceNdviMax: 0.30,
  wetSurfaceNdmiMin: 0.05,
});

const POST_HARVEST_CLASS_META = Object.freeze({
  0: { id: 'unknown', label: 'Inconclusivo', countsInValidArea: true },
  1: { id: 'greenResidualVegetation', label: 'Vegetação residual', countsInValidArea: true },
  2: { id: 'probableDryResidue', label: 'Palhada seca provável', countsInValidArea: true },
  3: { id: 'probableWetResidue', label: 'Palhada úmida aparente', countsInValidArea: true },
  4: { id: 'probableBareDrySoil', label: 'Solo exposto seco', countsInValidArea: true },
  5: { id: 'probableBareWetSoil', label: 'Solo exposto úmido', countsInValidArea: true },
  6: { id: 'water', label: 'Água', countsInValidArea: true },
  7: { id: 'masked', label: 'Mascarado', countsInValidArea: false },
});

/** Legenda Solo/cobertura (mesmas classes 0–7, rótulos de campo). */
const SOIL_COVER_CLASS_META = Object.freeze({
  0: { id: 'unknown', label: 'Inconclusivo', countsInValidArea: true },
  1: { id: 'greenVegetation', label: 'Vegetação verde', countsInValidArea: true },
  2: { id: 'dryResidue', label: 'Palhada', countsInValidArea: true },
  3: { id: 'wetResidue', label: 'Palhada úmida aparente', countsInValidArea: true },
  4: { id: 'bareDrySoil', label: 'Solo exposto', countsInValidArea: true },
  5: { id: 'bareWetSoil', label: 'Solo úmido aparente', countsInValidArea: true },
  6: { id: 'water', label: 'Água / umidade aparente', countsInValidArea: true },
  7: { id: 'masked', label: 'Mascarado', countsInValidArea: false },
});

/** NDRE: 1 baixo / 2 médio / 3 alto — cores = legenda (não stretch contínuo). */
const NDRE_CLASS_PALETTE = ['C62828', 'FDD835', '2E7D32'];
/** NDMI: 1 seco / 2 adequado / 3 úmido. */
const NDMI_CLASS_PALETTE = ['BF360C', '42A5F5', '1565C0'];

function isCategoricalCoverMode(mode) {
  return (
    mode === VISUAL_MODES.POST_HARVEST_COVER ||
    mode === VISUAL_MODES.BSI_SOIL ||
    mode === VISUAL_MODES.SENESCENCE_DESICCATION
  );
}

function isDiscreteIndexClassMode(mode) {
  return mode === VISUAL_MODES.NDRE || mode === VISUAL_MODES.NDMI_WATER_STRESS;
}

function isCategoricalRenderMode(mode) {
  return isCategoricalCoverMode(mode) || isDiscreteIndexClassMode(mode);
}

function classMetaForMode(mode) {
  if (mode === VISUAL_MODES.BSI_SOIL) return SOIL_COVER_CLASS_META;
  if (mode === VISUAL_MODES.SENESCENCE_DESICCATION) return SENESCENCE_CLASS_META;
  return POST_HARVEST_CLASS_META;
}

function selectedBandForMode(mode) {
  switch (mode) {
    case VISUAL_MODES.POST_HARVEST_COVER:
    case VISUAL_MODES.BSI_SOIL:
      return 'SURFACE_CLASS';
    case VISUAL_MODES.SENESCENCE_DESICCATION:
      return 'SENESCENCE_CLASS';
    case VISUAL_MODES.NDRE:
      return 'NDRE_CLASS';
    case VISUAL_MODES.NDMI_WATER_STRESS:
      return 'NDMI_CLASS';
    case VISUAL_MODES.SAVI:
      return 'SAVI';
    case VISUAL_MODES.NBR2:
      return 'NBR2';
    default:
      return 'NDVI';
  }
}

function renderTypeForMode(mode) {
  return isCategoricalRenderMode(mode) ? 'categorical' : 'continuous';
}

function buildSpectralContractFields({
  mode,
  objective = 'recommended',
  maskStats = {},
  stats = {},
  rendererVersion,
}) {
  const warnings = [];
  if (mode === VISUAL_MODES.POST_HARVEST_COVER) {
    warnings.push(
      'Classificação pós-colheita em calibração (post_harvest_v0.1) — confiança operacional, não acurácia de campo.',
    );
  }
  if (mode === VISUAL_MODES.BSI_SOIL) {
    warnings.push(
      'Solo e cobertura: classes estimadas (NDVI+BSI+NDMI+NDRE). Não confirma origem da palhada.',
    );
  }
  if (mode === VISUAL_MODES.SENESCENCE_DESICCATION) {
    warnings.push(
      'Senescência/dessecação: classes compostas (NDVI+NDRE). Evento operacional prevalece sobre o índice.',
    );
  }
  if (mode === VISUAL_MODES.NDVI_CONTRAST) {
    warnings.push(
      'Contraste relativo é só inspeção interna; não representa classes absolutas de vigor.',
    );
  }
  if (Number(maskStats.validPixelPercent) < 60) {
    warnings.push(
      'Poucos pixels válidos no talhão — interpretar com cautela.',
    );
  }
  if (
    mode === VISUAL_MODES.NDRE &&
    Number.isFinite(Number(stats.ndre_mean)) &&
    Number(stats.ndre_mean) < 0.2
  ) {
    warnings.push(
      'NDRE baixo: valor espectral técnico; sem plantio vinculado não interpretar como clorofila da cultura.',
    );
  }

  return {
    recommendation: {
      objective,
      visualMode: mode,
      selectedBand: selectedBandForMode(mode),
      renderType: renderTypeForMode(mode),
      rendererVersion,
      algorithmVersion: ALGORITHM_VERSION,
      classificationVersion: isCategoricalCoverMode(mode)
        ? CLASSIFICATION_VERSION
        : null,
      releaseStatus:
        mode === VISUAL_MODES.POST_HARVEST_COVER ? 'calibration' : 'operational',
    },
    quality: {
      validPixelCount: maskStats.validPixels ?? stats.validPixelCount ?? null,
      validPixelPercent: maskStats.validPixelPercent ?? null,
      maskedPixelCount: maskStats.maskedPixels ?? stats.maskedPixelCount ?? null,
      sclExcludedPixelCount: maskStats.sclExcludedPixels ?? null,
      invalidPercentInsidePlot: maskStats.invalidPercentInsidePlot ?? null,
      cloudMaskVersion: CLOUD_MASK_VERSION,
      maskVersion: MASK_VERSION,
      analysisScaleMeters: analysisScaleForMode(mode),
    },
    warnings,
  };
}

async function calculateSurfaceClassAreas(gee, {
  classification,
  geometry,
  scaleMeters = GEE_SWIR_SCALE_M,
  classMeta = POST_HARVEST_CLASS_META,
}) {
  if (!classification || !gee) {
    return {
      status: 'insufficientData',
      validPixelCount: 0,
      validAreaHa: 0,
      classAreas: [],
      dominantClass: null,
    };
  }
  const metaByCode = classMeta || POST_HARVEST_CLASS_META;
  const pixelArea = gee.Image.pixelArea();
  const areaBands = [];
  for (let code = 0; code <= 7; code += 1) {
    areaBands.push(
      pixelArea.updateMask(classification.eq(code)).rename(`c${code}`),
    );
  }
  const areas = await getInfo(
    gee.Image.cat(areaBands).reduceRegion({
      reducer: gee.Reducer.sum(),
      geometry,
      scale: scaleMeters,
      maxPixels: 1e9,
      bestEffort: true,
    }),
  );

  const pixelAreaM2 = scaleMeters * scaleMeters;
  let validAreaM2 = 0;
  const rows = [];
  for (let code = 0; code <= 7; code += 1) {
    const meta = metaByCode[code] || POST_HARVEST_CLASS_META[code];
    if (!meta) continue;
    const areaM2 = Number(areas?.[`c${code}`] || 0);
    if (!Number.isFinite(areaM2) || areaM2 <= 0) continue;
    if (meta.countsInValidArea) validAreaM2 += areaM2;
    rows.push({
      classCode: code,
      classId: meta.id,
      label: meta.label,
      areaHa: roundOrNull(areaM2 / 10000),
      areaM2: roundOrNull(areaM2),
      countsInValidArea: meta.countsInValidArea,
    });
  }

  if (validAreaM2 <= 0) {
    return {
      status: 'insufficientData',
      reason: 'Nenhum pixel válido foi retornado para esta camada.',
      validPixelCount: 0,
      validAreaHa: 0,
      classAreas: [],
      dominantClass: null,
    };
  }

  const classAreas = rows
    .filter((row) => row.countsInValidArea)
    .map((row) => ({
      classCode: row.classCode,
      classId: row.classId,
      label: row.label,
      areaHa: row.areaHa,
      percentValidArea: percent(row.areaM2, validAreaM2),
    }))
    .sort((a, b) => Number(b.percentValidArea || 0) - Number(a.percentValidArea || 0));

  const dominant = classAreas[0] || null;
  const bareSoilPercent = percent(
    (Number(areas?.c4 || 0) + Number(areas?.c5 || 0)),
    validAreaM2,
  );
  const strawPercent = percent(
    (Number(areas?.c2 || 0) + Number(areas?.c3 || 0)),
    validAreaM2,
  );
  const greenResidualPercent = percent(Number(areas?.c1 || 0), validAreaM2);

  return {
    status: 'ok',
    validPixelCount: Math.round(validAreaM2 / pixelAreaM2),
    validAreaHa: roundOrNull(validAreaM2 / 10000),
    classAreas,
    dominantClass: dominant
      ? { classCode: dominant.classCode, classId: dominant.classId }
      : null,
    bare_soil_percent: bareSoilPercent,
    straw_percent: strawPercent,
    green_residual_percent: greenResidualPercent,
  };
}

let initialized = false;
let initializing = null;
let ee = null;

function visualModes() {
  return Object.values(VISUAL_MODES);
}

function rendererVersionFor(mode) {
  switch (mode) {
    case VISUAL_MODES.NDVI_CONTRAST:
      return NDVI_ENGINE_VERSION;
    case VISUAL_MODES.NDVI_RELATIVE:
      return 'ndvi_relative_v2_gee_10m';
    case VISUAL_MODES.AGRONOMIC_CLASSES:
      return 'agronomic_classes_v2_gee_10m';
    case VISUAL_MODES.NDRE:
      return 'ndre_v5_discrete_classes_gee_20m';
    case VISUAL_MODES.SAVI:
      return 'savi_v3_abs_colormap_gee_10m';
    case VISUAL_MODES.BSI_SOIL:
      return 'bsi_soil_v5_categorical_cover_gee_20m';
    case VISUAL_MODES.POST_HARVEST_COVER:
      return 'post_harvest_cover_categorical_v1_cdse';
    case VISUAL_MODES.SENESCENCE_DESICCATION:
      return 'senescence_desiccation_v1_categorical_gee_20m';
    case VISUAL_MODES.NDMI_WATER_STRESS:
      return 'ndmi_water_stress_v5_discrete_classes_gee_20m';
    case VISUAL_MODES.NDVI_ABSOLUTE:
    default:
      return 'ndvi_absolute_v2_gee_10m';
  }
}

function readGeeCredentials() {
  const rawJson =
    process.env.GEE_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON ||
    '';
  if (rawJson.trim()) {
    const parsed = JSON.parse(rawJson);
    return {
      client_email: parsed.client_email,
      private_key: parsed.private_key,
      project_id: parsed.project_id,
    };
  }

  let privateKey =
    process.env.GEE_PRIVATE_KEY ||
    process.env.GEE_PRIVATE_KEY_B64 ||
    '';
  if (process.env.GEE_PRIVATE_KEY_B64 && !process.env.GEE_PRIVATE_KEY) {
    privateKey = Buffer.from(process.env.GEE_PRIVATE_KEY_B64, 'base64').toString('utf8');
  }

  return {
    client_email: process.env.GEE_CLIENT_EMAIL,
    private_key: privateKey,
    project_id: process.env.GEE_PROJECT_ID,
  };
}

async function loadEarthEngine() {
  if (ee) return ee;
  const mod = await import('@google/earthengine');
  ee = mod.default || mod;
  return ee;
}

async function ensureGeeInitialized() {
  const gee = await loadEarthEngine();
  if (initialized) return gee;
  if (initializing) {
    await initializing;
    return gee;
  }

  const credentials = readGeeCredentials();
  const clientEmail = String(credentials.client_email || '').trim();
  const privateKey = String(credentials.private_key || '').replace(/\\n/g, '\n').trim();
  const projectId = String(credentials.project_id || process.env.GEE_PROJECT_ID || '').trim();
  if (!clientEmail || !privateKey) {
    const err = new Error('Credenciais GEE ausentes.');
    err.code = 'gee_not_configured';
    err.status = 503;
    throw err;
  }

  initializing = new Promise((resolve, reject) => {
    gee.data.authenticateViaPrivateKey(
      { client_email: clientEmail, private_key: privateKey },
      () => {
        if (projectId && gee.data.setCloudApiUserProject) {
          gee.data.setCloudApiUserProject(projectId);
        }
        gee.initialize(
          null,
          null,
          () => {
            initialized = true;
            resolve(true);
          },
          (error) => reject(error),
        );
      },
      (error) => reject(error),
    );
  }).catch((error) => {
    initializing = null;
    const err = new Error(error?.message || String(error || 'Falha ao inicializar GEE'));
    err.code = 'gee_auth_failed';
    err.status = 502;
    throw err;
  });

  await initializing;
  return gee;
}

function getInfo(eeObject) {
  return new Promise((resolve, reject) => {
    eeObject.getInfo((value, error) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
}

function polygonToBounds(polygon) {
  const coords = polygon?.coordinates?.[0];
  if (!Array.isArray(coords) || !coords.length) return null;
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const point of coords) {
    const lon = Number(point?.[0]);
    const lat = Number(point?.[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    west = Math.min(west, lon);
    east = Math.max(east, lon);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  }
  if (![west, south, east, north].every(Number.isFinite)) return null;
  return { west, south, east, north };
}

function mapGeeScene({ sceneId, imageDate, cloudCoverage }) {
  return {
    scene_id: sceneId,
    id: sceneId,
    image_date: imageDate,
    source: 'gee_sentinel_2_l2a',
    provider: 'google_earth_engine',
    provider_used: 'google_earth_engine',
    processing_engine: 'google_earth_engine',
    cloud_coverage: cloudCoverage == null ? null : Number(cloudCoverage),
    resolution_m: 10,
    preview_url: null,
    status: 'available',
  };
}

function exclusiveEndDate(value) {
  if (!value) return value;
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function homogeneityLabel(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return null;
  if (n >= 75) return 'uniforme';
  if (n >= 45) return 'moderado';
  return 'heterogêneo';
}

function homogeneityScore({ std, p5, p95 }) {
  const spread = Number(p95) - Number(p5);
  if (!Number.isFinite(std) || !Number.isFinite(spread)) return null;
  const stdPenalty = Math.min(55, Math.max(0, std / 0.004));
  const spreadPenalty = Math.min(45, Math.max(0, spread / 0.0045));
  return Math.max(0, Math.min(100, Math.round(100 - stdPenalty - spreadPenalty)));
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function innerBufferedGeometry(geometry) {
  const bufferM = numberFromEnv('GEE_INNER_BUFFER_M', DEFAULT_INNER_BUFFER_M);
  if (!Number.isFinite(bufferM) || bufferM <= 0) return geometry;
  return geometry.buffer(-Math.abs(bufferM));
}

async function safeStatsGeometry(gee, geometry) {
  const bufferM = numberFromEnv('GEE_INNER_BUFFER_M', DEFAULT_INNER_BUFFER_M);
  let fullAreaHa = null;
  if (!Number.isFinite(bufferM) || bufferM <= 0) {
    try {
      fullAreaHa = Number(await getInfo(geometry.area(1))) / 10000;
    } catch (_) {}
    return { geometry, bufferAppliedM: 0, fullAreaHa };
  }

  const candidate = innerBufferedGeometry(geometry);
  try {
    const areas = await getInfo(
      gee.Dictionary({
        full: geometry.area(1),
        buffered: candidate.area(1),
      }),
    );
    const fullArea = Number(areas?.full);
    const bufferedArea = Number(areas?.buffered);
    fullAreaHa = Number.isFinite(fullArea) ? fullArea / 10000 : null;
    if (
      Number.isFinite(fullArea) &&
      Number.isFinite(bufferedArea) &&
      fullArea > 0 &&
      bufferedArea > fullArea * 0.25
    ) {
      return { geometry: candidate, bufferAppliedM: bufferM, fullAreaHa };
    }
  } catch (error) {
    console.warn('[NDVI_GEE_BUFFER_FALLBACK]', {
      bufferM,
      message: error?.message || String(error),
    });
  }
  return { geometry, bufferAppliedM: 0, fullAreaHa };
}

function maskIndexToGeometry(gee, image, geometry, bandName) {
  const plotMask = gee.Image.constant(1).clip(geometry).selfMask();
  return image.updateMask(plotMask).clip(geometry).rename(bandName);
}

function smoothForPreview(image, geometry, { categorical = false } = {}) {
  // Categórico: nearest — bicubic/median misturaria classes (verde/palhada/solo).
  if (categorical) {
    return image
      .resample('nearest')
      .updateMask(image.mask())
      .clip(geometry);
  }
  const radius = numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX);
  const resampled = image.resample('bicubic');
  if (!Number.isFinite(radius) || radius <= 0) {
    return resampled.updateMask(image.mask()).clip(geometry);
  }
  return resampled
    .focal_median(radius, 'circle', 'pixels')
    .updateMask(image.mask())
    .clip(geometry);
}

function roundOrNull(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(4)) : null;
}

function percent(value, totalArea) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || !Number.isFinite(totalArea) || totalArea <= 0) {
    return null;
  }
  return Number(((number / totalArea) * 100).toFixed(2));
}

function geometryFromPolygon(gee, polygon) {
  if (!polygon || polygon.type !== 'Polygon' || !Array.isArray(polygon.coordinates)) {
    const err = new Error('Polígono inválido para Google Earth Engine');
    err.code = 'plot_polygon_missing';
    err.status = 400;
    throw err;
  }
  return gee.Geometry.Polygon(polygon.coordinates);
}

function buildSclValidMask(image) {
  const scl = image.select('SCL');
  // Remove: no data, saturated, cloud shadow, cloud med/high, cirrus, snow.
  // Keep water (6) masked out of vegetation stats via separate water class when needed.
  return scl
    .neq(0)
    .and(scl.neq(1))
    .and(scl.neq(3))
    .and(scl.neq(8))
    .and(scl.neq(9))
    .and(scl.neq(10))
    .and(scl.neq(11));
}

function buildCloudScorePlusMask(gee, image) {
  const cs = image.select('cs_cdf', 'cs');
  const cdf = cs.select('cs_cdf');
  const threshold = MINIMUM_CLOUD_SCORE_CDF;
  return cdf.gte(threshold);
}

function buildCombinedClearMask(gee, image) {
  // SCL + Cloud Score+ (anexado antes via attachCloudScorePlus).
  return buildSclValidMask(image).and(
    image.select('cs_cdf').gte(MINIMUM_CLOUD_SCORE_CDF),
  );
}

export function attachCloudScorePlus(gee, image) {
  const csMatch = gee
    .ImageCollection(CLOUD_SCORE_PLUS)
    .filter(gee.Filter.eq('system:index', image.get('system:index')))
    .first();
  // Cloud Score+ can lag behind a newly published Sentinel scene. Keep the
  // SCL mask usable instead of evaluating Image.select on a null match.
  const sclOnlyFallback = gee.Image.constant([1, 1]).rename(['cs', 'cs_cdf']);
  const cloudScore = gee.Image(gee.Algorithms.If(
    csMatch,
    csMatch,
    sclOnlyFallback,
  ));
  return image.addBands(cloudScore.select(['cs', 'cs_cdf']), ['cs', 'cs_cdf'], true);
}

function toReflectance(gee, image) {
  const optical = image
    .select(['B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B8A', 'B11', 'B12'])
    .multiply(REFLECTANCE_SCALE);
  return gee.Image(optical
    .addBands(image.select('SCL'), null, true)
    .addBands(image.select(['cs', 'cs_cdf']), ['cs', 'cs_cdf'], true)
    .copyProperties(image, image.propertyNames()));
}

/**
 * Prepara imagem para análise:
 * 1) anexa Cloud Score+ (exceto fast);
 * 2) máscara SCL(+CS+);
 * 3) reflectância 0.0001 nas bandas ópticas.
 * Fast: só B4/B8/SCL — sem Cloud Score+ (muito mais rápido para preview).
 */
export function prepareAnalysisImage(gee, image, { fast = false } = {}) {
  if (fast) {
    const optical = image
      .select(['B4', 'B8'])
      .multiply(REFLECTANCE_SCALE);
    const withScl = gee.Image(optical
      .addBands(image.select('SCL'), null, true)
      .copyProperties(image, image.propertyNames()));
    return withScl.updateMask(buildSclValidMask(image));
  }
  const withCs = attachCloudScorePlus(gee, image);
  const reflectance = toReflectance(gee, withCs);
  return reflectance.updateMask(buildCombinedClearMask(gee, withCs));
}

function maskClouds(gee, image) {
  return prepareAnalysisImage(gee, image);
}

function isoDateOnly(d) {
  const x = d instanceof Date ? d : new Date(d);
  return x.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  const ms = Math.abs(new Date(a).getTime() - new Date(b).getTime());
  return Math.round(ms / 86400000);
}

function scoreGeeSceneCandidate({
  validPixelPercent = 0,
  cloudScoreQuality = 0.5,
  dateProximity01 = 0,
  temporalConsistency01 = 0.5,
}) {
  return (
    (validPixelPercent / 100) * 0.45 +
    cloudScoreQuality * 0.25 +
    dateProximity01 * 0.2 +
    temporalConsistency01 * 0.1
  );
}

/**
 * Preferência: cena individual válida.
 * Lookback: 10 → 20 → 35 → 60 dias.
 * Composição só como fallback curto (até 12 dias).
 */
async function resolveGeeAnalysisImage(gee, {
  sceneId,
  geometry,
  startDate,
  endDate,
  imageDate,
  maxCloud,
  allowCompositeFallback = true,
  fastPrepare = false,
}) {
  if (sceneId) {
    const identity = await resolveGeeSceneIdentity(gee, { sceneId, imageDate, geometry });
    sceneId = identity.sceneId;
    const image = prepareAnalysisImage(gee, gee.Image(sceneId), {
      fast: fastPrepare,
    });
    // Evita getInfo extras quando a data já veio do app (ganho ~1–3s).
    let acquisitionDate = imageDate ? isoDateOnly(imageDate) : null;
    if (!acquisitionDate) {
      acquisitionDate = isoDateOnly(
        new Date(Number(await getInfo(image.get('system:time_start')))),
      );
    }
    return {
      image,
      selectedSceneId: sceneId,
      requestedSceneId: identity.requestedSceneId,
      sceneResolution: identity.resolution,
      acquisitionDate,
      processingType: 'single_scene',
      compositeStart: null,
      compositeEnd: null,
      lookbackDaysUsed: null,
      imageScore: null,
    };
  }

  const requested = imageDate || endDate || isoDateOnly(new Date());
  const lookbacks = [10, 20, 35, 60];
  let best = null;

  for (const days of lookbacks) {
    const start = new Date(requested);
    start.setUTCDate(start.getUTCDate() - days);
    const collection = sentinelCollection(gee, {
      geometry,
      startDate: isoDateOnly(start),
      endDate: requested,
      maxCloud,
    }).limit(12);

    const meta = await getInfo(
      gee.Dictionary({
        ids: collection.aggregate_array('system:id'),
        times: collection.aggregate_array('system:time_start'),
        clouds: collection.aggregate_array('CLOUDY_PIXEL_PERCENTAGE'),
      }),
    );
    const ids = meta.ids || [];
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      const acq = isoDateOnly(new Date(Number(meta.times[i])));
      const sceneCloud = Number(meta.clouds[i] ?? 100);
      const image = prepareAnalysisImage(gee, gee.Image(id));
      const validMask = buildSclValidMask(image);
      const maskStats = await calculateGeeMaskStats(gee, {
        image,
        validMask,
        geometry,
        scaleMeters: GEE_SWIR_SCALE_M,
      });
      if (!(maskStats.validPixelPercent > 0)) continue;
      const dateProximity01 = Math.max(0, 1 - daysBetween(requested, acq) / Math.max(days, 1));
      const cloudScoreQuality = Math.max(0, 1 - sceneCloud / 100);
      const score = scoreGeeSceneCandidate({
        validPixelPercent: maskStats.validPixelPercent,
        cloudScoreQuality,
        dateProximity01,
        temporalConsistency01: 0.6,
      });
      if (!best || score > best.imageScore) {
        best = {
          image,
          selectedSceneId: id,
          acquisitionDate: acq,
          processingType: 'single_scene',
          compositeStart: null,
          compositeEnd: null,
          lookbackDaysUsed: days,
          imageScore: score,
          validPixelPercent: maskStats.validPixelPercent,
        };
      }
    }
    if (best && best.validPixelPercent >= 90) break;
    if (best) break;
  }

  if (best) return best;

  if (!allowCompositeFallback) {
    const err = new Error('Nenhuma cena individual válida encontrada no lookback');
    err.code = 'empty_scenes';
    err.status = 404;
    throw err;
  }

  const compositeEnd = new Date(requested);
  const compositeStart = new Date(requested);
  compositeStart.setUTCDate(compositeStart.getUTCDate() - 12);
  const composite = sentinelCollection(gee, {
    geometry,
    startDate: isoDateOnly(compositeStart),
    endDate: isoDateOnly(compositeEnd),
    maxCloud,
  })
    .map((img) => prepareAnalysisImage(gee, img))
    .median()
    .clip(geometry);

  return {
    image: composite,
    selectedSceneId: `composite_${isoDateOnly(compositeStart)}_${isoDateOnly(compositeEnd)}`,
    acquisitionDate: requested,
    processingType: 'composite',
    compositeStart: isoDateOnly(compositeStart),
    compositeEnd: isoDateOnly(compositeEnd),
    lookbackDaysUsed: 12,
    imageScore: null,
  };
}

export function buildNdviValidMask(gee, { image, ndvi, geometry, fast = false }) {
  const b4 = image.select('B4');
  const b8 = image.select('B8');
  const plotMask = gee.Image.constant(1).clip(geometry).selfMask();
  const bandMask = b4
    .mask()
    .and(b8.mask())
    .and(b4.gt(0))
    .and(b8.gt(0));
  const ndviMask = ndvi.gte(-1).and(ndvi.lte(1));
  // The fast preview contains B4/B8/SCL only. Cloud Score+ is loaded for
  // final renders; selecting cs_cdf here made every fast NDVI request fail.
  const clearMask = fast
    ? buildSclValidMask(image)
    : buildCombinedClearMask(gee, image);
  return clearMask
    .and(bandMask)
    .and(ndviMask)
    .updateMask(plotMask)
    .clip(geometry);
}

function buildIndexValidMask(gee, { image, index, geometry, bands }) {
  const plotMask = gee.Image.constant(1).clip(geometry).selfMask();
  const bandMask = bands
    .map((band) => image.select(band))
    .reduce((mask, bandImage) =>
      mask
        .and(bandImage.mask())
        .and(bandImage.gt(0)),
    gee.Image.constant(1));
  const indexMask = index.gte(-1).and(index.lte(1));
  return buildCombinedClearMask(gee, image)
    .and(bandMask)
    .and(indexMask)
    .updateMask(plotMask)
    .clip(geometry);
}

async function calculateGeeMaskStats(gee, { image, validMask, geometry, scaleMeters = GEE_RENDER_SCALE_M }) {
  const one = gee.Image.constant(1);
  const sclExcludedMask = buildSclValidMask(image).not();
  const counts = await getInfo(
    gee.Image.cat([
      one.rename('total'),
      one.updateMask(validMask).rename('valid'),
      one.updateMask(sclExcludedMask).rename('scl_excluded'),
    ]).reduceRegion({
      reducer: gee.Reducer.count(),
      geometry,
      scale: scaleMeters,
      maxPixels: 1e9,
      bestEffort: false,
      tileScale: 4,
    }),
  );
  const totalPixels = Number(counts?.total || 0);
  const validPixels = Number(counts?.valid || 0);
  const sclExcludedPixels = Number(counts?.scl_excluded || 0);
  const validPixelPercent = totalPixels > 0 ? (validPixels / totalPixels) * 100 : 0;
  const invalidPercentInsidePlot = Math.max(0, 100 - validPixelPercent);
  return {
    totalPixels,
    validPixels,
    maskedPixels: Math.max(0, totalPixels - validPixels),
    sclExcludedPixels,
    validPixelPercent,
    invalidPercentInsidePlot,
    cloudMaskVersion: CLOUD_MASK_VERSION,
    maskVersion: MASK_VERSION,
  };
}

function sentinelCollection(gee, { geometry, startDate, endDate, maxCloud }) {
  const cloudLimit = Number(maxCloud ?? process.env.GEE_MAX_CLOUD ?? DEFAULT_MAX_CLOUD);
  const s2 = gee
    .ImageCollection(DATASET)
    .filterBounds(geometry)
    .filterDate(startDate, exclusiveEndDate(endDate))
    .filter(gee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', cloudLimit));

  const cloudScore = gee.ImageCollection(CLOUD_SCORE_PLUS);
  const linked = s2.linkCollection(cloudScore, ['cs', 'cs_cdf']);

  return linked
    .map((image) => {
      const clear = buildCombinedClearMask(gee, image);
      return gee.Image(image
        .updateMask(clear)
        .copyProperties(image, [
          'system:time_start',
          'system:index',
          'CLOUDY_PIXEL_PERCENTAGE',
        ]));
    })
    // Preferência: cena individual com menos nuvem na metadata; scoring fino no polígono depois.
    .sort('CLOUDY_PIXEL_PERCENTAGE')
    .sort('system:time_start', false);
}

function buildClassAreaImage(gee, ndvi) {
  const pixelArea = gee.Image.pixelArea();
  const veryLow = ndvi.gte(0).and(ndvi.lt(0.3));
  const low = ndvi.gte(0.3).and(ndvi.lt(0.5));
  const medium = ndvi.gte(0.5).and(ndvi.lt(0.8));
  const high = ndvi.gte(0.8).and(ndvi.lte(1.0));
  return gee.Image.cat([
    pixelArea.updateMask(veryLow).rename('very_low'),
    pixelArea.updateMask(low).rename('low'),
    pixelArea.updateMask(medium).rename('medium'),
    pixelArea.updateMask(high).rename('high'),
  ]);
}

async function calculateSingleIndexStats(gee, { image, bandName, geometry }) {
  if (!image) return {};
  const stats = await getInfo(
    image.rename(bandName).reduceRegion({
      reducer: gee
        .Reducer.mean()
        .combine(gee.Reducer.minMax(), '', true)
        .combine(gee.Reducer.percentile([5, 25, 50, 75, 95]), '', true),
      geometry,
      scale: GEE_RENDER_SCALE_M,
      maxPixels: 1e9,
      bestEffort: true,
    }),
  );
  return {
    mean: roundOrNull(stats[`${bandName}_mean`] ?? stats[bandName]),
    min: roundOrNull(stats[`${bandName}_min`]),
    max: roundOrNull(stats[`${bandName}_max`]),
    p5: roundOrNull(stats[`${bandName}_p5`]),
    p25: roundOrNull(stats[`${bandName}_p25`]),
    p50: roundOrNull(stats[`${bandName}_p50`]),
    p75: roundOrNull(stats[`${bandName}_p75`]),
    p95: roundOrNull(stats[`${bandName}_p95`]),
  };
}

async function calculateThresholdPercents(gee, { baseImage, bands, geometry }) {
  const entries = Object.entries(bands).filter(([, image]) => image);
  if (!entries.length) return {};
  const areas = await getInfo(
    gee.Image.cat([
      gee.Image.pixelArea().updateMask(baseImage.mask()).rename('total'),
      ...entries.map(([name, image]) => gee.Image.pixelArea().updateMask(image).rename(name)),
    ]).reduceRegion({
      reducer: gee.Reducer.sum(),
      geometry,
      scale: GEE_RENDER_SCALE_M,
      maxPixels: 1e9,
      bestEffort: true,
    }),
  );
  const total = Number(areas?.total || 0);
  return Object.fromEntries(
    entries.map(([key]) => [key, percent(areas?.[key], total)]),
  );
}

async function calculateIndexStats(gee, { ndre, savi, bsi, ndmi, geometry }) {
  const [ndreStats, saviStats, bsiStats, ndmiStats] = await Promise.all([
    calculateSingleIndexStats(gee, { image: ndre, bandName: 'NDRE', geometry }),
    calculateSingleIndexStats(gee, { image: savi, bandName: 'SAVI', geometry }),
    calculateSingleIndexStats(gee, { image: bsi, bandName: 'BSI', geometry }),
    calculateSingleIndexStats(gee, { image: ndmi, bandName: 'NDMI', geometry }),
  ]);
  const [moistureBuckets, chlorophyllBuckets, soilCoverBuckets] = await Promise.all([
    ndmi
      ? calculateThresholdPercents(gee, {
          geometry,
          baseImage: ndmi,
          bands: {
            waterStressPercent: ndmi.lt(0.2),
            adequateMoisturePercent: ndmi.gte(0.2).and(ndmi.lt(0.4)),
            highMoisturePercent: ndmi.gte(0.4),
          },
        })
      : {},
    // NDRE absoluto (não p25/p75 relativo) — evita “Médio 100%” em cena uniforme baixa.
    ndre
      ? calculateThresholdPercents(gee, {
          geometry,
          baseImage: ndre,
          bands: {
            lowChlorophyllPercent: ndre.lt(0.2),
            mediumChlorophyllPercent: ndre.gte(0.2).and(ndre.lt(0.35)),
            highChlorophyllPercent: ndre.gte(0.35),
          },
        })
      : {},
    // BSI absoluto alinhado ao colormap local (baixo=veg, alto=solo).
    bsi
      ? calculateThresholdPercents(gee, {
          geometry,
          baseImage: bsi,
          bands: {
            vegetationCoverPercent: bsi.lt(0.05),
            strawPercent: bsi.gte(0.05).and(bsi.lt(0.2)),
            bareSoilPercent: bsi.gte(0.2),
          },
        })
      : {},
  ]);
  return {
    ndre_mean: ndreStats.mean,
    ndre_min: ndreStats.min,
    ndre_max: ndreStats.max,
    ndre_p5: ndreStats.p5,
    ndre_p25: ndreStats.p25,
    ndre_p50: ndreStats.p50,
    ndre_p75: ndreStats.p75,
    ndre_p95: ndreStats.p95,
    lowChlorophyllPercent: chlorophyllBuckets.lowChlorophyllPercent,
    mediumChlorophyllPercent: chlorophyllBuckets.mediumChlorophyllPercent,
    highChlorophyllPercent: chlorophyllBuckets.highChlorophyllPercent,
    savi_mean: saviStats.mean,
    savi_min: saviStats.min,
    savi_max: saviStats.max,
    savi_p5: saviStats.p5,
    savi_p50: saviStats.p50,
    savi_p95: saviStats.p95,
    bsi_mean: bsiStats.mean,
    bsi_min: bsiStats.min,
    bsi_max: bsiStats.max,
    bsi_p5: bsiStats.p5,
    bsi_p50: bsiStats.p50,
    bsi_p95: bsiStats.p95,
    bare_soil_percent: soilCoverBuckets.bareSoilPercent,
    straw_percent: soilCoverBuckets.strawPercent,
    vegetation_cover_percent: soilCoverBuckets.vegetationCoverPercent,
    ndmi_mean: ndmiStats.mean,
    ndmi_min: ndmiStats.min,
    ndmi_max: ndmiStats.max,
    ndmi_p5: ndmiStats.p5,
    ndmi_p50: ndmiStats.p50,
    ndmi_p95: ndmiStats.p95,
    waterStressPercent: moistureBuckets.waterStressPercent,
    adequateMoisturePercent: moistureBuckets.adequateMoisturePercent,
    highMoisturePercent: moistureBuckets.highMoisturePercent,
  };
}

async function calculateGeeNdviStats(gee, { ndvi, ndre, savi, bsi, ndmi, geometry }) {
  const basicStats = await getInfo(
    ndvi.reduceRegion({
      reducer: gee
        .Reducer.mean()
        .combine(gee.Reducer.minMax(), '', true)
        .combine(gee.Reducer.stdDev(), '', true)
        .combine(gee.Reducer.percentile([2, 5, 10, 25, 50, 75, 90, 95, 98]), '', true),
      geometry,
      scale: GEE_RENDER_SCALE_M,
      maxPixels: 1e9,
      bestEffort: true,
    }),
  );
  const classStats = await getInfo(
    buildClassAreaImage(gee, ndvi).reduceRegion({
      reducer: gee.Reducer.sum(),
      geometry,
      scale: GEE_RENDER_SCALE_M,
      maxPixels: 1e9,
      bestEffort: true,
    }),
  );

  const totalArea =
    Number(classStats.very_low || 0) +
    Number(classStats.low || 0) +
    Number(classStats.medium || 0) +
    Number(classStats.high || 0);
  const ndviStd = roundOrNull(basicStats.NDVI_stdDev);
  const p2 = roundOrNull(basicStats.NDVI_p2);
  const p5 = roundOrNull(basicStats.NDVI_p5);
  const p95 = roundOrNull(basicStats.NDVI_p95);
  const p98 = roundOrNull(basicStats.NDVI_p98);
  const homogeneity = homogeneityScore({ std: ndviStd, p5, p95 });
  const indexStats = await calculateIndexStats(gee, { ndre, savi, bsi, ndmi, geometry });

  return {
    ndvi_mean: roundOrNull(basicStats.NDVI_mean ?? basicStats.NDVI),
    ndvi_min: roundOrNull(basicStats.NDVI_min),
    ndvi_max: roundOrNull(basicStats.NDVI_max),
    ndvi_std: ndviStd,
    ndvi_p2: p2,
    ndvi_p5: p5,
    ndvi_p10: roundOrNull(basicStats.NDVI_p10),
    ndvi_p25: roundOrNull(basicStats.NDVI_p25),
    ndvi_p50: roundOrNull(basicStats.NDVI_p50),
    ndvi_p75: roundOrNull(basicStats.NDVI_p75),
    ndvi_p90: roundOrNull(basicStats.NDVI_p90),
    ndvi_p95: p95,
    ndvi_p98: p98,
    homogeneity_score: homogeneity,
    homogeneity_label: homogeneityLabel(homogeneity),
    very_low_percent: percent(classStats.very_low, totalArea),
    low_percent: percent(classStats.low, totalArea),
    medium_percent: percent(classStats.medium, totalArea),
    high_percent: percent(classStats.high, totalArea),
    contrast: {
      p2,
      p5,
      p10: roundOrNull(basicStats.NDVI_p10),
      p25: roundOrNull(basicStats.NDVI_p25),
      p50: roundOrNull(basicStats.NDVI_p50),
      p75: roundOrNull(basicStats.NDVI_p75),
      p90: roundOrNull(basicStats.NDVI_p90),
      p95,
      p98,
      min: roundOrNull(basicStats.NDVI_min),
      max: roundOrNull(basicStats.NDVI_max),
      std: ndviStd,
      homogeneity,
    },
    ...indexStats,
    classes: {
      veryLowPercent: percent(classStats.very_low, totalArea),
      lowVigorPercent: percent(classStats.low, totalArea),
      mediumVigorPercent: percent(classStats.medium, totalArea),
      highVigorPercent: percent(classStats.high, totalArea),
    },
  };
}

function isFastContrastOnly({ resolutionKind, modes }) {
  const plan = resolveFastPackagePlan({ resolutionKind, modes });
  return plan.fastContrastOnly;
}

function isFastLikeResolution(resolutionKind) {
  return resolutionKind === 'fast' || resolutionKind === 'fastPreview';
}

function isFinalLikeResolution(resolutionKind) {
  return resolutionKind === 'final' || resolutionKind === 'preview';
}

export function resolveFastPackagePlan({ resolutionKind, modes }) {
  const unique = [...new Set(Array.isArray(modes) ? modes : [])];
  if (isFastLikeResolution(resolutionKind) && unique.length > 0) {
    const fastSupportedModes = new Set([
      VISUAL_MODES.NDVI_CONTRAST,
      VISUAL_MODES.NDVI_ABSOLUTE,
      VISUAL_MODES.NDVI_RELATIVE,
      VISUAL_MODES.NDRE,
      VISUAL_MODES.NDMI_WATER_STRESS,
    ]);
    if (!unique.every((mode) => fastSupportedModes.has(mode))) {
      return {
        minimalIndices: false,
        fastContrastOnly: false,
        fastNeedsContrastStats: false,
        fastSingleMode: null,
        fastIndexModes: [],
      };
    }
    const mode = unique.length === 1 ? unique[0] : null;
    const ndviOnly = unique.every((item) =>
      item === VISUAL_MODES.NDVI_CONTRAST ||
      item === VISUAL_MODES.NDVI_ABSOLUTE ||
      item === VISUAL_MODES.NDVI_RELATIVE);
    // Absolute/relative/contrast: caminho leve (B04+B08+SCL + stats p5/p50/p95).
    if (ndviOnly) {
      return {
        minimalIndices: true,
        fastContrastOnly: true,
        fastNeedsContrastStats: true,
        fastSingleMode: mode,
        fastIndexModes: ['ndvi'],
      };
    }
    return {
      minimalIndices: true,
      fastContrastOnly: false,
      fastNeedsContrastStats: unique.includes(VISUAL_MODES.NDVI_CONTRAST),
      fastSingleMode: mode,
      fastIndexModes: [
        'ndvi',
        ifMode(unique.includes(VISUAL_MODES.NDRE), 'ndre'),
        ifMode(unique.includes(VISUAL_MODES.NDMI_WATER_STRESS), 'ndmi'),
      ].filter(Boolean),
    };
  }
  return {
    minimalIndices: false,
    fastContrastOnly: false,
    fastNeedsContrastStats: false,
    fastSingleMode: null,
    fastIndexModes: [],
  };
}

function ifMode(condition, value) {
  return condition ? value : null;
}

function bandsForFastPlan(plan) {
  if (!plan?.minimalIndices) {
    return ['B02', 'B04', 'B05', 'B08', 'B8A', 'B11', 'SCL'];
  }
  const indices = new Set(plan.fastIndexModes || []);
  const bands = new Set(['SCL']);
  if (indices.has('ndvi')) {
    bands.add('B04');
    bands.add('B08');
  }
  if (indices.has('ndre')) {
    bands.add('B05');
    bands.add('B8A');
  }
  if (indices.has('ndmi')) {
    bands.add('B08');
    bands.add('B11');
  }
  return [...bands];
}

function indexNeededForFastPlan(plan, indexName) {
  if (!plan?.minimalIndices) return true;
  if (plan.fastContrastOnly) return indexName === 'ndvi';
  if (Array.isArray(plan.fastIndexModes) && plan.fastIndexModes.length > 0) {
    return plan.fastIndexModes.includes(indexName);
  }
  switch (plan.fastSingleMode) {
    case VISUAL_MODES.NDRE:
      return indexName === 'ndvi' || indexName === 'ndre';
    case VISUAL_MODES.NDMI_WATER_STRESS:
      return indexName === 'ndvi' || indexName === 'ndmi';
    case VISUAL_MODES.BSI_SOIL:
      return indexName === 'ndvi' || indexName === 'bsi';
    case VISUAL_MODES.NDVI_ABSOLUTE:
    case VISUAL_MODES.NDVI_RELATIVE:
    case VISUAL_MODES.NDVI_CONTRAST:
      return indexName === 'ndvi';
    default:
      return indexName === 'ndvi';
  }
}

async function calculateGeeSingleIndexStatsFast(gee, { indexImage, geometry }) {
  const stats = await getInfo(
    indexImage.reduceRegion({
      reducer: gee.Reducer.mean(),
      geometry,
      scale: GEE_RENDER_SCALE_M,
      maxPixels: 1e9,
      bestEffort: true,
    }),
  );
  const firstKey = Object.keys(stats)[0];
  const mean = roundOrNull(firstKey ? stats[firstKey] : null);
  return mean;
}

async function calculateGeeRequestedIndexStatsFast(
  gee,
  { ndvi, ndre, ndmi, geometry, fastIndexModes = [] },
) {
  const requested = new Set(fastIndexModes);
  const entries = [
    ['ndvi_mean', 'ndvi', ndvi],
    ['ndre_mean', 'ndre', ndre],
    ['ndmi_mean', 'ndmi', ndmi],
  ].filter(([, key, image]) => requested.has(key) && image);
  const values = await Promise.all(
    entries.map(([, , image]) =>
      calculateGeeSingleIndexStatsFast(gee, {
        indexImage: image,
        geometry,
      })),
  );
  return Object.fromEntries(
    entries.map(([field], index) => [field, values[index]]),
  );
}

async function calculateGeeContrastStatsFast(gee, { ndvi, geometry }) {
  const basicStats = await getInfo(
    ndvi.reduceRegion({
      reducer: gee.Reducer.percentile([5, 50, 95])
        .combine(gee.Reducer.mean(), '', true)
        .combine(gee.Reducer.minMax(), '', true),
      geometry,
      scale: 20, // preview rápido
      maxPixels: 1e8,
      bestEffort: true,
    }),
  );
  const p5 = roundOrNull(basicStats.NDVI_p5);
  const p50 = roundOrNull(basicStats.NDVI_p50);
  const p95 = roundOrNull(basicStats.NDVI_p95);
  const spread =
    Number.isFinite(p5) && Number.isFinite(p95) ? Number(p95) - Number(p5) : null;
  // Aproxima σ a partir da amplitude p5–p95 (~3.3σ em distribuição normal).
  const approxStd =
    Number.isFinite(spread) ? Number((spread / 3.3).toFixed(4)) : null;
  const homogeneity = homogeneityScore({ std: approxStd, p5, p95 });
  return {
    ndvi_mean: roundOrNull(basicStats.NDVI_mean ?? basicStats.NDVI),
    ndvi_min: roundOrNull(basicStats.NDVI_min),
    ndvi_max: roundOrNull(basicStats.NDVI_max),
    ndvi_p5: p5,
    ndvi_p50: p50,
    ndvi_p95: p95,
    ndvi_std: approxStd,
    homogeneity_score: homogeneity,
    homogeneity_label: homogeneityLabel(homogeneity),
    contrast: {
      p5,
      p50,
      p95,
      rendererVersion: NDVI_ENGINE_VERSION,
      stretchMode: 'p5_p95',
    },
  };
}

function buildRawDerivedIndices(maskedImage, fastPlan) {
  let rawNdre = null;
  let rawSavi = null;
  let rawNdmi = null;
  let rawBsi = null;
  let rawNbr2 = null;
  if (!fastPlan?.minimalIndices) {
    rawNdre = maskedImage.normalizedDifference(['B8A', 'B5']);
    // MSAVI2 sobre reflectância 0..1. Mantém chave interna `savi` para
    // compatibilidade com raster/cache legado, sem alterar o valor científico.
    rawSavi = maskedImage.expression(
      '(2 * nir + 1 - sqrt(pow(2 * nir + 1, 2) - 8 * (nir - red))) / 2',
      {
        nir: maskedImage.select('B8'),
        red: maskedImage.select('B4'),
      },
    );
    rawNdmi = maskedImage.normalizedDifference(['B8', 'B11']);
    rawBsi = maskedImage.expression(
      '((swir + red) - (nir + blue)) / ((swir + red) + (nir + blue))',
      {
        swir: maskedImage.select('B11'),
        red: maskedImage.select('B4'),
        nir: maskedImage.select('B8'),
        blue: maskedImage.select('B2'),
      },
    );
    rawNbr2 = maskedImage.normalizedDifference(['B11', 'B12']);
    return { rawNdre, rawSavi, rawNdmi, rawBsi, rawNbr2 };
  }
  if (indexNeededForFastPlan(fastPlan, 'ndre')) {
    rawNdre = maskedImage.normalizedDifference(['B8A', 'B5']);
  }
  if (indexNeededForFastPlan(fastPlan, 'ndmi')) {
    rawNdmi = maskedImage.normalizedDifference(['B8', 'B11']);
  }
  if (indexNeededForFastPlan(fastPlan, 'savi')) {
    rawSavi = maskedImage.expression(
      '(2 * nir + 1 - sqrt(pow(2 * nir + 1, 2) - 8 * (nir - red))) / 2',
      {
        nir: maskedImage.select('B8'),
        red: maskedImage.select('B4'),
      },
    );
  }
  if (indexNeededForFastPlan(fastPlan, 'bsi')) {
    rawBsi = maskedImage.expression(
      '((swir + red) - (nir + blue)) / ((swir + red) + (nir + blue))',
      {
        swir: maskedImage.select('B11'),
        red: maskedImage.select('B4'),
        nir: maskedImage.select('B8'),
        blue: maskedImage.select('B2'),
      },
    );
  }
  if (indexNeededForFastPlan(fastPlan, 'nbr2')) {
    rawNbr2 = maskedImage.normalizedDifference(['B11', 'B12']);
  }
  return { rawNdre, rawSavi, rawNdmi, rawBsi, rawNbr2 };
}

function classifyPostHarvestCoverImage(gee, { ndvi, savi, ndre, ndmi, bsi, nbr2 }) {
  const t = POST_HARVEST_THRESHOLDS;
  const baseNdvi = ndvi;
  if (!baseNdvi || !gee) return null;

  // Pixels mascarados NÃO podem virar classe 0 (unknown) válida.
  const validMask = baseNdvi.mask();
  let classification = gee
    .Image(0)
    .rename('SURFACE_CLASS')
    .updateMask(validMask);

  const bareDry =
    baseNdvi.lte(t.bareSoilNdviMax).and(
      bsi ? bsi.gte(t.bareSoilBsiMin) : gee.Image(1),
    );
  const bareWet = bareDry.and(
    ndmi ? ndmi.gte(t.wetSurfaceNdmiMin) : gee.Image(0),
  );
  const dryResidue = baseNdvi
    .lte(t.dryResidueNdviMax)
    .and(baseNdvi.gt(t.bareSoilNdviMax * 0.5))
    .and(ndre ? ndre.lte(t.dryResidueNdreMax) : gee.Image(1))
    .and(bsi ? bsi.lte(t.dryResidueBsiMax) : gee.Image(1));
  const wetResidue = baseNdvi
    .lte(t.wetSurfaceNdviMax)
    .and(ndmi ? ndmi.gte(t.wetSurfaceNdmiMin) : gee.Image(0))
    .and(bsi ? bsi.lt(t.bareSoilBsiMin + 0.05) : gee.Image(1));
  const greenResidual = baseNdvi.gte(t.greenResidualNdviMin).and(
    savi
      ? savi.gte(t.greenResidualSaviMin)
      : ndre
        ? ndre.gte(0.18)
        : gee.Image(1),
  );

  classification = classification.where(bareDry, 4);
  classification = classification.where(bareWet, 5);
  classification = classification.where(dryResidue, 2);
  classification = classification.where(wetResidue, 3);
  classification = classification.where(greenResidual, 1);
  // nbr2 opcional: reforça resíduo seco quando SWIR2 disponível
  if (nbr2) {
    const dryResidueNbr2 = dryResidue.and(nbr2.gte(0.05));
    classification = classification.where(dryResidueNbr2, 2);
  }

  // Catch-all NDVI removido: pixels sem evidência multi-índice ficam inconclusivos (0).
  return classification.updateMask(validMask).toUint8();
}

/** Classes discretas NDRE alinhadas à legenda Baixo/Médio/Alto. */
function classifyNdreClassImage(gee, ndre) {
  if (!ndre || !gee) return null;
  const validMask = ndre.mask();
  let classification = gee
    .Image(0)
    .rename('NDRE_CLASS')
    .updateMask(validMask);
  classification = classification.where(ndre.lt(0.2), 1);
  classification = classification.where(ndre.gte(0.2).and(ndre.lt(0.35)), 2);
  classification = classification.where(ndre.gte(0.35), 3);
  return classification.updateMask(validMask).toUint8();
}

/** Classes discretas NDMI alinhadas à legenda Seco/Adequado/Úmido. */
function classifyNdmiClassImage(gee, ndmi) {
  if (!ndmi || !gee) return null;
  const validMask = ndmi.mask();
  let classification = gee
    .Image(0)
    .rename('NDMI_CLASS')
    .updateMask(validMask);
  classification = classification.where(ndmi.lt(0.2), 1);
  classification = classification.where(ndmi.gte(0.2).and(ndmi.lt(0.4)), 2);
  classification = classification.where(ndmi.gte(0.4), 3);
  return classification.updateMask(validMask).toUint8();
}

/** Classes SENESCENCE_CLASS: ativo / senescendo / dessecado. */
function classifySenescenceClassImage(gee, { ndvi, ndre }) {
  if (!ndvi || !gee) return null;
  const validMask = ndvi.mask();
  let classification = gee
    .Image(0)
    .rename('SENESCENCE_CLASS')
    .updateMask(validMask);

  const active = ndvi.gte(0.45).and(ndre ? ndre.gte(0.22) : gee.Image(1));
  const senescing = ndvi.gte(0.25).and(ndvi.lt(0.45));
  const desiccated = ndvi.lt(0.25).or(
    ndre ? ndre.lt(0.12).and(ndvi.lt(0.40)) : gee.Image(0),
  );

  classification = classification.where(desiccated, 3);
  classification = classification.where(senescing, 2);
  classification = classification.where(active, 1);

  const stillUnknown = classification.eq(0);
  classification = classification.where(stillUnknown.and(ndvi.gte(0.40)), 1);
  classification = classification.where(
    stillUnknown.and(ndvi.gte(0.25).and(ndvi.lt(0.40))),
    2,
  );
  classification = classification.where(stillUnknown.and(ndvi.lt(0.25)), 3);

  return classification.updateMask(validMask).toUint8();
}

function resolveIndexImage({ mode, ndvi, ndre, savi, bsi, ndmi, nbr2, geeApi = null }) {
  switch (mode) {
    case VISUAL_MODES.NDRE:
      return classifyNdreClassImage(geeApi || ee, ndre);
    case VISUAL_MODES.SAVI:
      return savi || null;
    case VISUAL_MODES.BSI_SOIL:
      // Solo/cobertura = classificação multi-índice (não BSI contínuo chapado).
      return classifyPostHarvestCoverImage(geeApi || ee, {
        ndvi,
        savi,
        ndre,
        ndmi,
        bsi,
        nbr2,
      });
    case VISUAL_MODES.POST_HARVEST_COVER:
      return classifyPostHarvestCoverImage(geeApi || ee, {
        ndvi,
        savi,
        ndre,
        ndmi,
        bsi,
        nbr2,
      });
    case VISUAL_MODES.SENESCENCE_DESICCATION:
      return classifySenescenceClassImage(geeApi || ee, { ndvi, ndre });
    case VISUAL_MODES.NBR2:
      return nbr2 || null;
    case VISUAL_MODES.NDMI_WATER_STRESS:
      return classifyNdmiClassImage(geeApi || ee, ndmi);
    default:
      return ndvi;
  }
}

function analysisScaleForMode(mode) {
  switch (mode) {
    case VISUAL_MODES.NDRE:
    case VISUAL_MODES.NDMI_WATER_STRESS:
    case VISUAL_MODES.BSI_SOIL:
    case VISUAL_MODES.POST_HARVEST_COVER:
    case VISUAL_MODES.SENESCENCE_DESICCATION:
    case VISUAL_MODES.NBR2:
      return GEE_SWIR_SCALE_M;
    default:
      return GEE_RENDER_SCALE_M;
  }
}

function buildSceneCacheKeyParts({
  farmId,
  plotId,
  geometryHash,
  objective,
  imageId,
  requestedDate,
}) {
  const req = String(requestedDate || '').slice(0, 10);
  return [
    farmId || '',
    plotId || '',
    geometryHash || '',
    objective || '',
    imageId || '',
    ALGORITHM_VERSION,
    CLASSIFICATION_VERSION,
    req,
    CLOUD_MASK_VERSION,
  ].join('|');
}

function resolveContrastStretch(stats = {}) {
  const low = stats.ndvi_p2 ?? stats.contrast?.p2 ?? stats.ndvi_p5 ?? stats.contrast?.p5;
  const high = stats.ndvi_p98 ?? stats.contrast?.p98 ?? stats.ndvi_p95 ?? stats.contrast?.p95;
  let min = low == null ? -0.2 : Number(low);
  let max = high == null ? 1 : Number(high);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
    min = -0.2;
    max = 1;
  }
  min = Math.max(-1, Math.min(1, min));
  max = Math.max(-1, Math.min(1, max));
  if (max - min < 0.08) {
    const center = (min + max) / 2;
    min = Math.max(-1, Math.min(0.92, center - 0.04));
    max = min + 0.08;
  }
  return {
    min, max, gamma: 1,
    lowContrastScene: high != null && low != null && Number(high) - Number(low) < 0.08,
    stretchMode: 'p2_p98_min_amplitude_v2',
  };
}

function legacyResolveContrastStretch(stats = {}) {
  const p2 = Number(stats.ndvi_p2 ?? stats.contrast?.p2);
  const p98 = Number(stats.ndvi_p98 ?? stats.contrast?.p98);
  const p5 = Number(stats.ndvi_p5 ?? stats.contrast?.p5);
  const p95 = Number(stats.ndvi_p95 ?? stats.contrast?.p95);
  const p50 = Number(stats.ndvi_p50 ?? stats.contrast?.p50);
  const std = Number(stats.ndvi_std ?? stats.contrast?.std);

  // Para talhões muito verdes, p2/p98 pode capturar borda/solo/estrada e
  // abrir demais a escala, deixando tudo verde. O contraste agronômico deve
  // priorizar a faixa robusta p5/p95 quando ela já tem amplitude útil.
  if (Number.isFinite(p5) && Number.isFinite(p95) && p95 > p5) {
    const robustRange = p95 - p5;
    if (
      robustRange < 0.03 &&
      Number.isFinite(p2) &&
      Number.isFinite(p98) &&
      p98 > p2
    ) {
      return {
        min: p2,
        max: p98,
        gamma: 0.85,
        lowContrastScene: true,
        stretchMode: 'low_contrast_p2_p98_gamma',
      };
    }
    if (robustRange >= 0.03) {
      return {
        min: p5,
        max: p95,
        gamma: 1,
        lowContrastScene: false,
        stretchMode: 'p5_p95_robust',
      };
    }
  }

  if (Number.isFinite(p2) && Number.isFinite(p98) && p98 > p2) {
    const range = p98 - p2;
    const p2LooksLikeOutlier =
      Number.isFinite(p5) && Number.isFinite(p50) && p5 - p2 > Math.max(0.05, (p50 - p5) * 2.5);
    const p98LooksLikeOutlier =
      Number.isFinite(p95) && Number.isFinite(p50) && p98 - p95 > Math.max(0.05, (p95 - p50) * 2.5);
    if (
      range >= 0.035 &&
      !p2LooksLikeOutlier &&
      !p98LooksLikeOutlier
    ) {
      return {
        min: p2,
        max: p98,
        gamma: 1,
        lowContrastScene: false,
        stretchMode: 'p2_p98',
      };
    }
  }

  if (Number.isFinite(p50) && Number.isFinite(std) && std > 0) {
    return {
      min: Math.max(-1, p50 - 2 * std),
      max: Math.min(1, p50 + 2 * std),
      gamma: 1,
      lowContrastScene: false,
      stretchMode: 'std_2sigma',
    };
  }

  return {
    min: Number.isFinite(p5) ? p5 : 0,
    max: Number.isFinite(p95) && p95 > p5 ? p95 : 1,
    gamma: 1,
    lowContrastScene: false,
    stretchMode: 'p5_p95',
  };
}

export function visualizationFor({ mode = VISUAL_MODES.NDVI_CONTRAST, stats = {} } = {}) {
  if (mode === VISUAL_MODES.NDVI_CONTRAST) {
    const stretch = resolveContrastStretch(stats);
    return {
      min: stretch.min,
      max: stretch.max,
      // Earth Engine rejeita gamma junto com palette em Image.visualize().
      // O contraste científico continua definido por min/max; gamma fica só
      // nos metadados de diagnóstico e nunca altera o índice numérico.
      palette: NDVI_AGRONOMIC_PALETTE,
      forceRgbOutput: true,
    };
  }
  if (mode === VISUAL_MODES.BSI_SOIL || mode === VISUAL_MODES.POST_HARVEST_COVER) {
    // Categorical: classes 0–7, sem stretch relativo.
    return {
      min: 0,
      max: 7,
      palette: POST_HARVEST_PALETTE,
      forceRgbOutput: true,
    };
  }
  if (mode === VISUAL_MODES.SENESCENCE_DESICCATION) {
    return {
      min: 1,
      max: 3,
      palette: SENESCENCE_CLASS_PALETTE,
      forceRgbOutput: true,
    };
  }
  if (mode === VISUAL_MODES.NDMI_WATER_STRESS) {
    // Classes discretas 1–3 = Seco / Adequado / Úmido (legenda).
    return {
      min: 1,
      max: 3,
      palette: NDMI_CLASS_PALETTE,
      forceRgbOutput: true,
    };
  }
  if (mode === VISUAL_MODES.NDRE) {
    // Classes discretas 1–3 = Baixo / Médio / Alto clorofila.
    return {
      min: 1,
      max: 3,
      palette: NDRE_CLASS_PALETTE,
      forceRgbOutput: true,
    };
  }
  return {
    min: mode === VISUAL_MODES.NDVI_ABSOLUTE ? 0 : Number(stats.ndvi_min ?? 0),
    max: mode === VISUAL_MODES.NDVI_ABSOLUTE ? 1 : Number(stats.ndvi_max ?? 1),
    palette: NDVI_AGRONOMIC_PALETTE,
    forceRgbOutput: true,
  };
}

export function attachPreviewColorBuckets(stats, pngBuffer, mode) {
  if (mode !== VISUAL_MODES.NDVI_CONTRAST || !pngBuffer?.length) return;
  try {
    const png = PNG.sync.read(pngBuffer);
    const colorBuckets = colorBucketsFromRgbaPixels(png.data);
    if (!colorBuckets) return;
    stats.contrast = {
      ...(stats.contrast || {}),
      colorBuckets,
    };
    Object.assign(stats, colorBuckets);
  } catch (error) {
    console.warn('[NDVI_GEE_COLOR_BUCKETS_UNAVAILABLE]', {
      reason: error?.message || String(error),
    });
  }
}

async function downloadPng(url, fetchImpl, { timeoutMs = 90_000 } = {}) {
  const response = await fetchImpl(url, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const err = new Error(`GEE thumbnail falhou com status ${response.status}`);
    err.code = 'GEE_THUMB_ERROR';
    err.status = 502;
    throw err;
  }
  return Buffer.from(await response.arrayBuffer());
}

function preferredThumbSize(areaHa) {
  const configured = numberFromEnv('GEE_THUMB_SIZE', NaN);
  if (Number.isFinite(configured) && configured >= 2048) return Math.round(configured);
  const area = Number(areaHa);
  if (Number.isFinite(area) && area > 1000) return 4096;
  if (Number.isFinite(area) && area > 500) return 3072;
  return DEFAULT_THUMB_SIZE;
}

function thumbnailSizes(areaHa) {
  const configured = numberFromEnv('GEE_THUMB_SIZE', NaN);
  const preferred = preferredThumbSize(areaHa);
  const fallbacks = preferred >= 4096
    ? [4096, 3072, DEFAULT_THUMB_SIZE, 1536]
    : preferred >= 3072
      ? [3072, DEFAULT_THUMB_SIZE, 1536]
      : [DEFAULT_THUMB_SIZE, 1536];
  return [...new Set([configured, preferred, ...fallbacks])]
    .filter((size) => Number.isFinite(size) && size > 0)
    .map((size) => Math.round(size));
}

export function packageThumbSizes(areaHa, modeCount = 1, resolutionKind = 'preview') {
  if (isFastLikeResolution(resolutionKind)) {
    const configured = numberFromEnv(
      'GEE_FAST_PREVIEW_THUMB_SIZE',
      numberFromEnv('GEE_FAST_THUMB_SIZE', 384),
    );
    // Preview rápido: 384px basta para mapa no celular (antes 512–2048).
    return [Math.max(256, Math.min(512, Math.round(configured)))];
  }
  if (resolutionKind === 'final') {
    const configured = numberFromEnv('GEE_FINAL_THUMB_SIZE', 1024);
    return [Math.max(512, Math.round(configured))];
  }
  const configured = numberFromEnv('GEE_PACKAGE_THUMB_SIZE', NaN);
  if (Number.isFinite(configured) && configured > 0) {
    return [Math.max(384, Math.min(512, Math.round(configured)))];
  }
  // Preview do mapa mobile: entrega progressiva leve. Exportações/final usam
  // caminho próprio e não devem elevar o custo desta primeira imagem.
  return [modeCount > 1 ? 384 : 512];
}

export function createGeeTileUrl(image, { timeoutMs = 10_000 } = {}) {
  if (!image?.getMapId) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error('Tempo esgotado ao criar sessao de tiles GEE.');
      error.code = 'gee_map_session_timeout';
      reject(error);
    }, timeoutMs);
    image.getMapId({}, (mapInfo, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const url = String(mapInfo?.urlFormat || '').trim();
      if (!/^https:\/\//i.test(url) ||
          !url.includes('{z}') ||
          !url.includes('{x}') ||
          !url.includes('{y}')) {
        const invalid = new Error('GEE retornou formato de tile invalido.');
        invalid.code = 'gee_map_session_invalid';
        reject(invalid);
        return;
      }
      resolve(url);
    });
  });
}

async function mapWithConcurrency(items, concurrency, mapper) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

async function renderVisualPngWithFallback({
  image,
  fallbackImage,
  stats,
  mode,
  geometry,
  areaHa,
  fetchImpl,
  thumbSizes = null,
}) {
  let lastError = null;
  const candidates = [
    { image, smoothingApplied: true },
    fallbackImage ? { image: fallbackImage, smoothingApplied: false } : null,
  ].filter(Boolean);
  const sizesToTry = Array.isArray(thumbSizes) && thumbSizes.length
    ? thumbSizes
    : thumbnailSizes(areaHa);
  for (const candidate of candidates) {
    for (const size of sizesToTry) {
      try {
        const visual = candidate.image
          .visualize(visualizationFor({ mode, stats }))
          .updateMask(candidate.image.mask())
          .clip(geometry);
        const thumbUrl = visual.getThumbURL({
          // Mantém o mesmo bbox geográfico do overlay; o buffer interno aparece
          // como transparência dentro desse bbox, sem esticar a imagem.
          region: geometry,
          dimensions: size,
          format: 'png',
        });
        const thumbTimeoutMs = size <= 512 ? 45_000 : 90_000;
        return {
          buffer: await downloadPng(thumbUrl, fetchImpl, {
            timeoutMs: thumbTimeoutMs,
          }),
          visual,
          thumbSize: size,
          smoothingApplied: candidate.smoothingApplied,
        };
      } catch (error) {
        lastError = error;
        console.warn('[NDVI_GEE_THUMB_FALLBACK]', {
          size,
          smoothingApplied: candidate.smoothingApplied,
          message: error?.message || String(error),
        });
      }
    }
  }
  throw lastError || new Error('Falha ao gerar thumbnail GEE');
}

export async function createGeeNdviEngine({ publicBaseUrl = '', fetchImpl = global.fetch } = {}) {
  await ensureGeeInitialized();

  return {
    async searchGeeScenes({ polygon, startDate, endDate, maxCloud }) {
      const gee = await ensureGeeInitialized();
      const geometry = geometryFromPolygon(gee, polygon);
      const collection = sentinelCollection(gee, {
        geometry,
        startDate,
        endDate,
        maxCloud,
      }).limit(50);
      const metadata = await getInfo(
        gee.Dictionary({
          ids: collection.aggregate_array('system:id'),
          times: collection.aggregate_array('system:time_start'),
          clouds: collection.aggregate_array('CLOUDY_PIXEL_PERCENTAGE'),
        }),
      );
      const ids = metadata.ids || [];
      const times = metadata.times || [];
      const clouds = metadata.clouds || [];
      return ids.map((sceneId, index) =>
        mapGeeScene({
          sceneId,
          imageDate: new Date(Number(times[index])).toISOString().slice(0, 10),
          cloudCoverage: clouds[index],
        }),
      );
    },

    async generateGeeNdviLayer({
      sceneId,
      polygon,
      startDate,
      endDate,
      imageDate,
      maxCloud,
      farmId,
      plotId,
      visualMode = VISUAL_MODES.NDVI_ABSOLUTE,
      resolutionKind = 'preview',
      allowCompositeFallback = true,
      requestedDate,
      objective = 'recommended',
    }) {
      const gee = await ensureGeeInitialized();
      const mode = visualModes().includes(visualMode) ? visualMode : VISUAL_MODES.NDVI_ABSOLUTE;
      const fastPlan = resolveFastPackagePlan({ resolutionKind, modes: [mode] });
      const fastContrastOnly = fastPlan.fastContrastOnly;
      const geometry = geometryFromPolygon(gee, polygon);
      const statsGeometry = await safeStatsGeometry(gee, geometry);
      const plotGeometry = geometry;
      const resolved = await resolveGeeAnalysisImage(gee, {
        sceneId,
        geometry,
        startDate: startDate || imageDate,
        endDate: endDate || imageDate,
        imageDate: imageDate || requestedDate,
        maxCloud,
        allowCompositeFallback,
        fastPrepare: fastContrastOnly,
      });
      const image = resolved.image;
      const selectedSceneId = resolved.selectedSceneId;
      if (!selectedSceneId) {
        const err = new Error('Nenhuma imagem adequada foi encontrada para o período selecionado');
        err.code = 'empty_scenes';
        err.status = 404;
        throw err;
      }

      const cloudCoverage = await getInfo(image.get('CLOUDY_PIXEL_PERCENTAGE')).catch(() => null);
      const selectedImageDate = resolved.acquisitionDate;

      // Já mascarada + reflectância; não reaplicar maskClouds.
      const maskedImage = image;
      const rawNdvi = maskedImage.normalizedDifference(['B8', 'B4']);
      const {
        rawNdre,
        rawSavi,
        rawNdmi,
        rawBsi,
        rawNbr2,
      } = buildRawDerivedIndices(maskedImage, fastPlan);

      const statsValidMask = buildNdviValidMask(gee, {
        image: maskedImage,
        ndvi: rawNdvi,
        geometry: statsGeometry.geometry,
        fast: fastContrastOnly,
      });
      const renderValidMask = buildNdviValidMask(gee, {
        image: maskedImage,
        ndvi: rawNdvi,
        geometry: plotGeometry,
        fast: fastContrastOnly,
      });
      let statsNdreMask = null;
      let statsNdmiMask = null;
      let renderNdreMask = null;
      let renderNdmiMask = null;
      if (rawNdre) {
        statsNdreMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdre,
          geometry: statsGeometry.geometry,
          bands: ['B8A', 'B5'],
        });
        renderNdreMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdre,
          geometry: plotGeometry,
          bands: ['B8A', 'B5'],
        });
      }
      if (rawNdmi) {
        statsNdmiMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdmi,
          geometry: statsGeometry.geometry,
          bands: ['B8', 'B11'],
        });
        renderNdmiMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdmi,
          geometry: plotGeometry,
          bands: ['B8', 'B11'],
        });
      }
      const ndvi = maskIndexToGeometry(gee, rawNdvi.updateMask(statsValidMask), statsGeometry.geometry, 'NDVI');
      const ndre = rawNdre && statsNdreMask
        ? maskIndexToGeometry(gee, rawNdre.updateMask(statsNdreMask), statsGeometry.geometry, 'NDRE')
        : null;
      const savi = rawSavi
        ? maskIndexToGeometry(gee, rawSavi.updateMask(statsValidMask), statsGeometry.geometry, 'SAVI')
        : null;
      const ndmi = rawNdmi && statsNdmiMask
        ? maskIndexToGeometry(gee, rawNdmi.updateMask(statsNdmiMask), statsGeometry.geometry, 'NDMI')
        : null;
      const bsi = rawBsi
        ? maskIndexToGeometry(gee, rawBsi.updateMask(statsValidMask), statsGeometry.geometry, 'BSI')
        : null;
      const nbr2 = rawNbr2
        ? maskIndexToGeometry(gee, rawNbr2.updateMask(statsValidMask), statsGeometry.geometry, 'NBR2')
        : null;
      const renderNdvi = maskIndexToGeometry(gee, rawNdvi.updateMask(renderValidMask), plotGeometry, 'NDVI');
      const renderNdre = rawNdre && renderNdreMask
        ? maskIndexToGeometry(gee, rawNdre.updateMask(renderNdreMask), plotGeometry, 'NDRE')
        : null;
      const renderSavi = rawSavi
        ? maskIndexToGeometry(gee, rawSavi.updateMask(renderValidMask), plotGeometry, 'SAVI')
        : null;
      const renderNdmi = rawNdmi && renderNdmiMask
        ? maskIndexToGeometry(gee, rawNdmi.updateMask(renderNdmiMask), plotGeometry, 'NDMI')
        : null;
      const renderBsi = rawBsi
        ? maskIndexToGeometry(gee, rawBsi.updateMask(renderValidMask), plotGeometry, 'BSI')
        : null;
      const renderNbr2 = rawNbr2
        ? maskIndexToGeometry(gee, rawNbr2.updateMask(renderValidMask), plotGeometry, 'NBR2')
        : null;

      const rendererVersion = rendererVersionFor(mode);
      const maskStats = await calculateGeeMaskStats(gee, {
        image,
        validMask: renderValidMask,
        geometry: plotGeometry,
        scaleMeters: fastContrastOnly ? 30 : GEE_RENDER_SCALE_M,
      });
      const stats = fastContrastOnly
        ? await calculateGeeContrastStatsFast(gee, {
            ndvi,
            geometry: statsGeometry.geometry,
          })
        : fastPlan.fastSingleMode && ndre
          ? await (async () => {
              const [ndviMean, ndreMean] = await Promise.all([
                calculateGeeSingleIndexStatsFast(gee, {
                  indexImage: ndvi,
                  geometry: statsGeometry.geometry,
                }),
                calculateGeeSingleIndexStatsFast(gee, {
                  indexImage: ndre,
                  geometry: statsGeometry.geometry,
                }),
              ]);
              return { ndvi_mean: ndviMean, ndre_mean: ndreMean };
            })()
          : fastPlan.fastSingleMode && ndmi
            ? await (async () => {
                const [ndviMean, ndmiMean] = await Promise.all([
                  calculateGeeSingleIndexStatsFast(gee, {
                    indexImage: ndvi,
                    geometry: statsGeometry.geometry,
                  }),
                  calculateGeeSingleIndexStatsFast(gee, {
                    indexImage: ndmi,
                    geometry: statsGeometry.geometry,
                  }),
                ]);
                return { ndvi_mean: ndviMean, ndmi_mean: ndmiMean };
              })()
            : await calculateGeeNdviStats(gee, {
                ndvi,
                ndre,
                savi,
                bsi,
                ndmi,
                geometry: statsGeometry.geometry,
              });
      const minValidPixels = numberFromEnv('GEE_MIN_VALID_PIXELS', 20);
      stats.validPixelCount = maskStats.validPixels;
      stats.maskedPixelCount = maskStats.maskedPixels;
      stats.sclExcludedPixelCount = maskStats.sclExcludedPixels;
      stats.validAreaHa = roundOrNull((maskStats.validPixels * (fastContrastOnly ? 30 : GEE_RENDER_SCALE_M) * (fastContrastOnly ? 30 : GEE_RENDER_SCALE_M)) / 10000);
      stats.maskedAreaHa = roundOrNull((maskStats.maskedPixels * GEE_RENDER_SCALE_M * GEE_RENDER_SCALE_M) / 10000);
      if (maskStats.validPixels < minValidPixels) {
        const err = new Error('insufficient_valid_ndvi_pixels');
        err.code = 'ndvi_contrast_not_computed';
        err.status = 422;
        err.details = {
          reason: 'insufficient_valid_pixels',
          validPixelCount: maskStats.validPixels,
          maskedPixelCount: maskStats.maskedPixels,
          minValidPixels,
          sclExcludedPixelCount: maskStats.sclExcludedPixels,
        };
        throw err;
      }
      const p5 = stats.ndvi_p5 ?? stats.contrast?.p5;
      const p50 = stats.ndvi_p50 ?? stats.contrast?.p50;
      const p95 = stats.ndvi_p95 ?? stats.contrast?.p95;
      const range = p95 != null && p5 != null ? Number((p95 - p5).toFixed(4)) : null;
      const contrastStretch = resolveContrastStretch(stats);

      if (mode === VISUAL_MODES.NDVI_CONTRAST) {
        const validContrast =
          [p5, p50, p95].every(
            (value) => value != null && Number.isFinite(Number(value)),
          ) &&
          Number(p5) <= Number(p50) &&
          Number(p50) <= Number(p95);
        if (!validContrast) {
          const err = new Error('invalid_or_missing_percentiles');
          err.code = 'ndvi_contrast_not_computed';
          err.status = 422;
          throw err;
        }
        stats.contrast = {
          ...(stats.contrast || {}),
          p5,
          p50,
          p95,
          rendererVersion,
          stretchMode: contrastStretch.stretchMode,
          stretchMin: roundOrNull(contrastStretch.min),
          stretchMax: roundOrNull(contrastStretch.max),
          gamma: contrastStretch.gamma,
          lowContrastScene: contrastStretch.lowContrastScene,
          edgeBufferM: statsGeometry.bufferAppliedM,
          smoothingRadiusPx: numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX),
        };
      } else {
        stats.contrast = stats.contrast
          ? { ...stats.contrast, rendererVersion, edgeBufferM: statsGeometry.bufferAppliedM }
          : { rendererVersion, edgeBufferM: statsGeometry.bufferAppliedM };
      }

      const ndviMean = Number(stats.ndvi_mean);
      const ndviP50 = Number(stats.ndvi_p50);
      const ndmiMean = Number(stats.ndmi_mean);
      const ndmiP5 = Number(stats.ndmi_p5);
      const ndmiP95 = Number(stats.ndmi_p95);
      const ndreMean = Number(stats.ndre_mean);
      const ndreP25 = Number(stats.ndre_p25);
      stats.evidence = {
        hasProbableWaterStress:
          Number(stats.waterStressPercent || 0) >= 5 ||
          (Number.isFinite(ndmiMean) && ndmiMean < 0.1),
        hasMoistureGradient:
          Number.isFinite(ndmiP5) &&
          Number.isFinite(ndmiP95) &&
          ndmiP95 - ndmiP5 >= 0.12,
        hasLocalizedDryZone: Number(stats.waterStressPercent || 0) >= 8,
        waterStressPercent: stats.waterStressPercent ?? null,
        hasLowChlorophyllZone: Number(stats.lowChlorophyllPercent || 0) >= 10,
        hasNdreNdviMismatch:
          Number.isFinite(ndviP50) &&
          Number.isFinite(ndreMean) &&
          ndviP50 >= 0.75 &&
          ndreMean <= 0.28,
        ndreMean: stats.ndre_mean ?? null,
        lowChlorophyllPercent: stats.lowChlorophyllPercent ?? null,
        ndviLowNdmiLow:
          Number.isFinite(ndviMean) &&
          Number.isFinite(ndmiMean) &&
          ndviMean < 0.6 &&
          ndmiMean < 0.1,
        ndviHighNdreLow:
          Number.isFinite(ndviP50) &&
          Number.isFinite(ndreP25) &&
          ndviP50 >= 0.75 &&
          ndreP25 <= 0.25,
      };

      const rawRenderImage = resolveIndexImage({
        mode,
        ndvi: renderNdvi,
        ndre: renderNdre,
        savi: renderSavi,
        bsi: renderBsi,
        ndmi: renderNdmi,
        nbr2: renderNbr2,
        geeApi: gee,
      });
      if (!rawRenderImage) {
        const err = new Error(
          `Índice ${mode} indisponível nesta cena (banda/cálculo ausente).`,
        );
        err.code = 'GEE_INDEX_UNAVAILABLE';
        err.status = 422;
        throw err;
      }

      stats.renderType = renderTypeForMode(mode);
      stats.selectedBand = selectedBandForMode(mode);
      if (isCategoricalCoverMode(mode)) {
        const surfaceAreas = await calculateSurfaceClassAreas(gee, {
          classification: rawRenderImage,
          geometry: plotGeometry,
          scaleMeters: analysisScaleForMode(mode),
          classMeta: classMetaForMode(mode),
        });
        stats.classAreas = surfaceAreas.classAreas;
        stats.classAreaStatus = surfaceAreas.status;
        stats.dominantClass = surfaceAreas.dominantClass;
        if (surfaceAreas.status === 'insufficientData') {
          stats.validPixelCount = 0;
          stats.validAreaHa = 0;
        } else {
          stats.validPixelCount = surfaceAreas.validPixelCount;
          stats.validAreaHa = surfaceAreas.validAreaHa;
          if (surfaceAreas.bare_soil_percent != null) {
            stats.bare_soil_percent = surfaceAreas.bare_soil_percent;
          }
          if (surfaceAreas.straw_percent != null) {
            stats.straw_percent = surfaceAreas.straw_percent;
          }
          if (surfaceAreas.green_residual_percent != null) {
            stats.green_residual_percent = surfaceAreas.green_residual_percent;
            stats.vegetation_cover_percent = surfaceAreas.green_residual_percent;
          }
        }
        if (!Array.isArray(stats.classAreas) || stats.classAreas.length === 0) {
          const err = new Error(
            'Nenhum pixel válido foi retornado para esta camada.',
          );
          err.code = 'GEE_INSUFFICIENT_CLASS_PIXELS';
          err.status = 422;
          err.details = {
            reason: surfaceAreas.reason || 'insufficientData',
            validPixelCount: surfaceAreas.validPixelCount || 0,
            selectedBand: selectedBandForMode(mode),
            renderType: 'categorical',
          };
          throw err;
        }
      }

      const renderImage = fastContrastOnly
        ? rawRenderImage.clip(plotGeometry)
        : smoothForPreview(rawRenderImage, plotGeometry, {
            categorical: isCategoricalRenderMode(mode),
          });
      const thumbSizesToUse = packageThumbSizes(
        statsGeometry.fullAreaHa,
        1,
        resolutionKind,
      );
      const renderedPng = await renderVisualPngWithFallback({
        image: renderImage,
        fallbackImage: rawRenderImage,
        stats,
        mode,
        geometry: plotGeometry,
        areaHa: statsGeometry.fullAreaHa,
        fetchImpl,
        thumbSizes: thumbSizesToUse,
      });
      const tileUrlPromise = createGeeTileUrl(renderedPng.visual).catch((error) => {
        console.warn('[NDVI_GEE_TILE_SESSION_UNAVAILABLE]', {
          sceneId: selectedSceneId,
          mode,
          code: error?.code || 'gee_map_session_failed',
          message: error?.message || String(error),
        });
        return null;
      });
      const pngBuffer = renderedPng.buffer;
      attachPreviewColorBuckets(stats, pngBuffer, mode);
      const rasterValidation = validateRasterResult({
        image: pngBuffer,
        polygon,
        bounds: polygonToBounds(polygon),
        stats,
        mode,
        final: !isFastLikeResolution(resolutionKind),
      });
      if (!rasterValidation.ok) {
        const error = new Error(`Raster GEE rejeitado: ${rasterValidation.code}`);
        error.code = rasterValidation.code;
        error.status = 422;
        error.details = rasterValidation;
        throw error;
      }
      const previewUrl = await storeNdviPreviewPng({
        farmId,
        plotId,
        sceneId: selectedSceneId,
        imageDate: selectedImageDate,
        visualMode: mode,
        rendererVersion,
        buffer: pngBuffer,
      });
      const tileUrl = await tileUrlPromise;

      console.log('[NDVI_RENDER_DISPATCH]');
      console.log('provider=google_earth_engine');
      console.log(`visualMode=${mode}`);
      console.log(`rendererVersion=${rendererVersion}`);
      console.log('modeSupported=true');
      console.log('[NDVI_GEE_MASK]', {
        ...maskStats,
        minValidPixels,
        p5,
        p50,
        p95,
      });
      console.log('[NDVI_SENTINEL_RELIABILITY]', {
        ndviEngineVersion: rendererVersion,
        dataset: DATASET,
        productLevel: 'L2A',
        redBand: 'B4',
        nirBand: 'B8',
        sclAvailable: true,
        cloudMaskVersion: CLOUD_MASK_VERSION,
        validPixelCount: maskStats.validPixels,
        maskedPixelCount: maskStats.maskedPixels,
        sclExcludedPixelCount: maskStats.sclExcludedPixels,
        bounds: polygonToBounds(polygon),
      });
      console.log('[NDVI_VISUAL_QUALITY]', {
        scale: GEE_RENDER_SCALE_M,
        dimensions: renderedPng.thumbSize,
        smoothing: renderedPng.smoothingApplied
          ? `focal_median_${numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX)}px`
          : 'none',
        resample: 'bicubic',
        p5,
        p50,
        p95,
        visualMin: stats.contrast?.stretchMin,
        visualMax: stats.contrast?.stretchMax,
        lowContrastScene: Boolean(stats.contrast?.lowContrastScene),
      });
      console.log('[NDVI_MASK_ALPHA]', {
        validPixels: maskStats.validPixels,
        maskedPixels: maskStats.maskedPixels,
        transparentPixels: maskStats.maskedPixels,
        outsidePolygonTransparent: true,
      });
      console.log('[NDVI_RENDER_V2_FINAL]', {
        visualMode: mode,
        p5,
        p50,
        p95,
        range,
        stretchMode: stats.contrast?.stretchMode,
        stretchMin: stats.contrast?.stretchMin,
        stretchMax: stats.contrast?.stretchMax,
        scaleM: GEE_RENDER_SCALE_M,
        thumbSize: renderedPng.thumbSize,
        edgeBufferM: statsGeometry.bufferAppliedM,
        smoothingRadiusPx: renderedPng.smoothingApplied
          ? numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX)
          : 0,
        rendererVersion,
        provider: 'google_earth_engine',
        alphaOutsidePolygon: true,
      });

      const agronomicStats = {
        ...stats,
        schema_version: 'ndvi_v3',
        ndvi_schema_version: 3,
        visual_mode: mode,
        renderer_version: rendererVersion,
        available_visual_modes: visualModes(),
        bounds: polygonToBounds(polygon),
        provider: 'google_earth_engine',
        processing_engine: 'google_earth_engine',
        gee_render_scale_m: GEE_RENDER_SCALE_M,
        gee_thumb_size: renderedPng.thumbSize,
        gee_inner_buffer_m: statsGeometry.bufferAppliedM,
        gee_smoothing_radius_px: renderedPng.smoothingApplied
          ? numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX)
          : 0,
        ...buildSpectralContractFields({
          mode,
          objective,
          maskStats,
          stats,
          rendererVersion,
        }),
        source_context: {
          dataset: DATASET,
          collectionId: DATASET,
          productLevel: 'L2A',
          redBand: 'B4',
          nirBand: 'B8',
          sclAvailable: true,
          usesUnclassifiedScl: true,
          cloudMaskVersion: CLOUD_MASK_VERSION,
          maskVersion: MASK_VERSION,
          algorithmVersion: ALGORITHM_VERSION,
          classificationVersion: CLASSIFICATION_VERSION,
          processingType: typeof resolved !== 'undefined' ? resolved.processingType : 'single_scene',
          compositeStart: typeof resolved !== 'undefined' ? resolved.compositeStart : null,
          compositeEnd: typeof resolved !== 'undefined' ? resolved.compositeEnd : null,
          lookbackDaysUsed: typeof resolved !== 'undefined' ? resolved.lookbackDaysUsed : null,
          imageScore: typeof resolved !== 'undefined' ? resolved.imageScore : null,
          imageId: selectedSceneId,
          requestedSceneId: resolved.requestedSceneId || sceneId,
          sceneResolution: resolved.sceneResolution || 'date_search',
          acquisitionDate: selectedImageDate,
          nativeAnalysisScaleMeters: analysisScaleForMode(mode),
          ndviEngineVersion: rendererVersion,
          rasterWidth: renderedPng.thumbSize,
          rasterHeight: renderedPng.thumbSize,
          bboxRequested: polygonToBounds(polygon),
          bboxReturned: polygonToBounds(polygon),
          crs: 'EPSG:4326',
          resolutionMeters: analysisScaleForMode(mode),
          fieldPolygonBounds: polygonToBounds(polygon),
          overlayBounds: polygonToBounds(polygon),
          validPixelCount: maskStats.validPixels,
          maskedPixelCount: maskStats.maskedPixels,
          sclExcludedPixelCount: maskStats.sclExcludedPixels,
          validPixelPercent: maskStats.validPixelPercent,
          invalidPercentInsidePlot: maskStats.invalidPercentInsidePlot,
        },
      };

      return {
        scene_id: selectedSceneId,
        provider: 'google_earth_engine',
        provider_used: 'google_earth_engine',
        source: 'gee_sentinel_2_l2a',
        processing_engine: 'google_earth_engine',
        image_date: selectedImageDate,
        cloud_coverage:
          cloudCoverage == null || Number.isNaN(Number(cloudCoverage))
            ? null
            : Number(cloudCoverage),
        resolution_m: 10,
        preview_url: previewUrl || (pngBuffer.length <= 900_000
          ? `data:image/png;base64,${pngBuffer.toString('base64')}`
          : null),
        tile_url: tileUrl,
        raster_url: null,
        raster_available: false,
        bounds: polygonToBounds(polygon),
        raster_validation: rasterValidation,
        layer_status: rasterValidation.layerStatus,
        resolution_kind: resolutionKind,
        polygon_masked: true,
        status: previewUrl ? 'generated' : 'metadata_only',
        visual_mode: mode,
        available_visual_modes: visualModes(),
        contrast: stats.contrast,
        agronomic_stats_json: agronomicStats,
        ...stats,
      };
    },

    async generateGeeNdviLayerPackage({
      sceneId,
      polygon,
      startDate,
      endDate,
      imageDate,
      maxCloud,
      farmId,
      plotId,
      modes = visualModes(),
      resolutionKind = 'preview',
      allowCompositeFallback = true,
      requestedDate,
      objective = 'recommended',
    }) {
      const startedAt = Date.now();
      const gee = await ensureGeeInitialized();
      const requestedModes = Array.isArray(modes) && modes.length
        ? modes.filter((mode) => visualModes().includes(mode))
        : visualModes();
      const uniqueModes = [...new Set(requestedModes)];
      const fastPlan = resolveFastPackagePlan({ resolutionKind, modes: uniqueModes });
      const fastContrastOnly = fastPlan.fastContrastOnly;
      const fastNeedsContrastStats = fastPlan.fastNeedsContrastStats;
      const fastIndexModes = fastPlan.fastIndexModes;
      const minimalIndices = fastPlan.minimalIndices;
      const geometry = geometryFromPolygon(gee, polygon);
      const statsGeometry = await safeStatsGeometry(gee, geometry);
      const plotGeometry = geometry;
      const resolved = await resolveGeeAnalysisImage(gee, {
        sceneId,
        geometry,
        startDate: startDate || imageDate,
        endDate: endDate || imageDate,
        imageDate: imageDate || requestedDate,
        maxCloud,
        allowCompositeFallback,
        fastPrepare: fastContrastOnly,
      });
      const image = resolved.image;
      const selectedSceneId = resolved.selectedSceneId;
      if (!selectedSceneId) {
        const err = new Error('Nenhuma imagem adequada foi encontrada para o período selecionado');
        err.code = 'empty_scenes';
        err.status = 404;
        throw err;
      }

      const cloudCoverage = await getInfo(image.get('CLOUDY_PIXEL_PERCENTAGE')).catch(() => null);
      const selectedImageDate = resolved.acquisitionDate;
      const maskedImage = image;

      // Pacote único da cena: as bandas são selecionadas uma vez e todos os
      // índices são derivados desse mesmo contexto GEE.
      const rawNdvi = maskedImage.normalizedDifference(['B8', 'B4']);
      const {
        rawNdre,
        rawSavi,
        rawNdmi,
        rawBsi,
        rawNbr2,
      } = buildRawDerivedIndices(maskedImage, fastPlan);

      const statsValidMask = buildNdviValidMask(gee, {
        image: maskedImage,
        ndvi: rawNdvi,
        geometry: statsGeometry.geometry,
        fast: fastContrastOnly,
      });
      const renderValidMask = buildNdviValidMask(gee, {
        image: maskedImage,
        ndvi: rawNdvi,
        geometry: plotGeometry,
        fast: fastContrastOnly,
      });
      let statsNdreMask = null;
      let statsNdmiMask = null;
      let renderNdreMask = null;
      let renderNdmiMask = null;
      if (rawNdre) {
        statsNdreMask = buildIndexValidMask(gee, {
          image,
          index: rawNdre,
          geometry: statsGeometry.geometry,
          bands: ['B8A', 'B5'],
        });
        renderNdreMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdre,
          geometry: plotGeometry,
          bands: ['B8A', 'B5'],
        });
      }
      if (rawNdmi) {
        statsNdmiMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdmi,
          geometry: statsGeometry.geometry,
          bands: ['B8', 'B11'],
        });
        renderNdmiMask = buildIndexValidMask(gee, {
          image: maskedImage,
          index: rawNdmi,
          geometry: plotGeometry,
          bands: ['B8', 'B11'],
        });
      }

      const ndvi = maskIndexToGeometry(gee, rawNdvi.updateMask(statsValidMask), statsGeometry.geometry, 'NDVI');
      const ndre = rawNdre && statsNdreMask
        ? maskIndexToGeometry(gee, rawNdre.updateMask(statsNdreMask), statsGeometry.geometry, 'NDRE')
        : null;
      const savi = rawSavi
        ? maskIndexToGeometry(gee, rawSavi.updateMask(statsValidMask), statsGeometry.geometry, 'SAVI')
        : null;
      const ndmi = rawNdmi && statsNdmiMask
        ? maskIndexToGeometry(gee, rawNdmi.updateMask(statsNdmiMask), statsGeometry.geometry, 'NDMI')
        : null;
      const bsi = rawBsi
        ? maskIndexToGeometry(gee, rawBsi.updateMask(statsValidMask), statsGeometry.geometry, 'BSI')
        : null;
      const nbr2 = rawNbr2
        ? maskIndexToGeometry(gee, rawNbr2.updateMask(statsValidMask), statsGeometry.geometry, 'NBR2')
        : null;
      const renderNdvi = maskIndexToGeometry(gee, rawNdvi.updateMask(renderValidMask), plotGeometry, 'NDVI');
      const renderNdre = rawNdre && renderNdreMask
        ? maskIndexToGeometry(gee, rawNdre.updateMask(renderNdreMask), plotGeometry, 'NDRE')
        : null;
      const renderSavi = rawSavi
        ? maskIndexToGeometry(gee, rawSavi.updateMask(renderValidMask), plotGeometry, 'SAVI')
        : null;
      const renderNdmi = rawNdmi && renderNdmiMask
        ? maskIndexToGeometry(gee, rawNdmi.updateMask(renderNdmiMask), plotGeometry, 'NDMI')
        : null;
      const renderBsi = rawBsi
        ? maskIndexToGeometry(gee, rawBsi.updateMask(renderValidMask), plotGeometry, 'BSI')
        : null;
      const renderNbr2 = rawNbr2
        ? maskIndexToGeometry(gee, rawNbr2.updateMask(renderValidMask), plotGeometry, 'NBR2')
        : null;

      const maskStats = await calculateGeeMaskStats(gee, {
        image,
        validMask: renderValidMask,
        geometry: plotGeometry,
        scaleMeters: fastContrastOnly ? 30 : GEE_RENDER_SCALE_M,
      });
      const baseStats = fastContrastOnly
        ? await calculateGeeContrastStatsFast(gee, {
            ndvi,
            geometry: statsGeometry.geometry,
          })
        : fastIndexModes.length > 0
          ? await (async () => {
              const [indexStats, contrastStats] = await Promise.all([
                calculateGeeRequestedIndexStatsFast(gee, {
                  ndvi,
                  ndre,
                  ndmi,
                  geometry: statsGeometry.geometry,
                  fastIndexModes,
                }),
                fastNeedsContrastStats
                  ? calculateGeeContrastStatsFast(gee, {
                      ndvi,
                      geometry: statsGeometry.geometry,
                    })
                  : Promise.resolve({}),
              ]);
              return { ...contrastStats, ...indexStats };
            })()
            : await calculateGeeNdviStats(gee, {
                ndvi,
                ndre,
                savi,
                bsi,
                ndmi,
                geometry: statsGeometry.geometry,
              });
      const minValidPixels = numberFromEnv('GEE_MIN_VALID_PIXELS', 20);
      baseStats.validPixelCount = maskStats.validPixels;
      baseStats.maskedPixelCount = maskStats.maskedPixels;
      baseStats.sclExcludedPixelCount = maskStats.sclExcludedPixels;
      baseStats.validAreaHa = roundOrNull((maskStats.validPixels * GEE_RENDER_SCALE_M * GEE_RENDER_SCALE_M) / 10000);
      baseStats.maskedAreaHa = roundOrNull((maskStats.maskedPixels * GEE_RENDER_SCALE_M * GEE_RENDER_SCALE_M) / 10000);
      if (maskStats.validPixels < minValidPixels) {
        const err = new Error('insufficient_valid_ndvi_pixels');
        err.code = 'ndvi_contrast_not_computed';
        err.status = 422;
        err.details = {
          reason: 'insufficient_valid_pixels',
          validPixelCount: maskStats.validPixels,
          maskedPixelCount: maskStats.maskedPixels,
          minValidPixels,
          sclExcludedPixelCount: maskStats.sclExcludedPixels,
        };
        throw err;
      }

      const p5 = baseStats.ndvi_p5 ?? baseStats.contrast?.p5;
      const p50 = baseStats.ndvi_p50 ?? baseStats.contrast?.p50;
      const p95 = baseStats.ndvi_p95 ?? baseStats.contrast?.p95;
      const contrastStretch = resolveContrastStretch(baseStats);
      const validContrast =
        [p5, p50, p95].every(
          (value) => value != null && Number.isFinite(Number(value)),
        ) &&
        Number(p5) <= Number(p50) &&
        Number(p50) <= Number(p95);
      if (uniqueModes.includes(VISUAL_MODES.NDVI_CONTRAST) && !validContrast) {
        const err = new Error('invalid_or_missing_percentiles');
        err.code = 'ndvi_contrast_not_computed';
        err.status = 422;
        throw err;
      }

      const ndviMean = Number(baseStats.ndvi_mean);
      const ndviP50 = Number(baseStats.ndvi_p50);
      if (!fastContrastOnly) {
        const ndmiMean = Number(baseStats.ndmi_mean);
        const ndmiP5 = Number(baseStats.ndmi_p5);
        const ndmiP95 = Number(baseStats.ndmi_p95);
        const ndreMean = Number(baseStats.ndre_mean);
        const ndreP25 = Number(baseStats.ndre_p25);
        baseStats.evidence = {
          hasProbableWaterStress:
            Number(baseStats.waterStressPercent || 0) >= 5 ||
            (Number.isFinite(ndmiMean) && ndmiMean < 0.1),
          hasMoistureGradient:
            Number.isFinite(ndmiP5) &&
            Number.isFinite(ndmiP95) &&
            ndmiP95 - ndmiP5 >= 0.12,
          hasLocalizedDryZone: Number(baseStats.waterStressPercent || 0) >= 8,
          waterStressPercent: baseStats.waterStressPercent ?? null,
          hasLowChlorophyllZone: Number(baseStats.lowChlorophyllPercent || 0) >= 10,
          hasNdreNdviMismatch:
            Number.isFinite(ndviP50) &&
            Number.isFinite(ndreMean) &&
            ndviP50 >= 0.75 &&
            ndreMean <= 0.28,
          ndreMean: baseStats.ndre_mean ?? null,
          lowChlorophyllPercent: baseStats.lowChlorophyllPercent ?? null,
          ndviLowNdmiLow:
            Number.isFinite(ndviMean) &&
            Number.isFinite(ndmiMean) &&
            ndviMean < 0.6 &&
            ndmiMean < 0.1,
          ndviHighNdreLow:
            Number.isFinite(ndviP50) &&
            Number.isFinite(ndreP25) &&
            ndviP50 >= 0.75 &&
            ndreP25 <= 0.25,
        };
      }

      console.log('[Package] GEE scene package prepared', {
        field: plotId,
        scene: selectedSceneId,
        resolution: resolutionKind,
        fastContrastOnly,
        bands: bandsForFastPlan(fastPlan),
        modes: uniqueModes,
        elapsedMs: Date.now() - startedAt,
      });

      const layersByMode = {};
      const statusesByMode = {};
      const packageThumbSizesToUse = packageThumbSizes(
        statsGeometry.fullAreaHa,
        uniqueModes.length,
        resolutionKind,
      );
      const renderConcurrency = numberFromEnv('GEE_PACKAGE_RENDER_CONCURRENCY', 4);
      console.log('[Package] GEE parallel mode render', {
        field: plotId,
        scene: selectedSceneId,
        modes: uniqueModes,
        concurrency: renderConcurrency,
        thumbSizes: packageThumbSizesToUse,
      });
      const modeResults = await mapWithConcurrency(
        uniqueModes,
        renderConcurrency,
        async (mode) => {
          const modeStartedAt = Date.now();
          try {
            const rendererVersion = rendererVersionFor(mode);
            const stats = JSON.parse(JSON.stringify(baseStats));
            if (mode === VISUAL_MODES.NDVI_CONTRAST) {
              stats.contrast = {
                ...(stats.contrast || {}),
                p5,
                p50,
                p95,
                rendererVersion,
                stretchMode: contrastStretch.stretchMode,
                stretchMin: roundOrNull(contrastStretch.min),
                stretchMax: roundOrNull(contrastStretch.max),
                gamma: contrastStretch.gamma,
                lowContrastScene: contrastStretch.lowContrastScene,
                edgeBufferM: statsGeometry.bufferAppliedM,
                smoothingRadiusPx: numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX),
              };
            } else {
              stats.contrast = stats.contrast
                ? { ...stats.contrast, rendererVersion, edgeBufferM: statsGeometry.bufferAppliedM }
                : { rendererVersion, edgeBufferM: statsGeometry.bufferAppliedM };
            }

            const rawRenderImage = resolveIndexImage({
              mode,
              ndvi: renderNdvi,
              ndre: renderNdre,
              savi: renderSavi,
              bsi: renderBsi,
              ndmi: renderNdmi,
              nbr2: renderNbr2,
              geeApi: gee,
            });
            if (!rawRenderImage) {
              return {
                mode,
                status: 'unavailable',
                code: 'GEE_INDEX_UNAVAILABLE',
                message: `Índice ${mode} indisponível nesta cena.`,
              };
            }

            stats.renderType = renderTypeForMode(mode);
            stats.selectedBand = selectedBandForMode(mode);
            if (isCategoricalCoverMode(mode)) {
              const surfaceAreas = await calculateSurfaceClassAreas(gee, {
                classification: rawRenderImage,
                geometry: plotGeometry,
                scaleMeters: analysisScaleForMode(mode),
                classMeta: classMetaForMode(mode),
              });
              stats.classAreas = surfaceAreas.classAreas;
              stats.classAreaStatus = surfaceAreas.status;
              stats.dominantClass = surfaceAreas.dominantClass;
              if (surfaceAreas.status === 'insufficientData') {
                stats.validPixelCount = 0;
                stats.validAreaHa = 0;
              } else {
                stats.validPixelCount = surfaceAreas.validPixelCount;
                stats.validAreaHa = surfaceAreas.validAreaHa;
                if (surfaceAreas.bare_soil_percent != null) {
                  stats.bare_soil_percent = surfaceAreas.bare_soil_percent;
                }
                if (surfaceAreas.straw_percent != null) {
                  stats.straw_percent = surfaceAreas.straw_percent;
                }
                if (surfaceAreas.green_residual_percent != null) {
                  stats.green_residual_percent =
                    surfaceAreas.green_residual_percent;
                  stats.vegetation_cover_percent =
                    surfaceAreas.green_residual_percent;
                }
              }
              if (!Array.isArray(stats.classAreas) || stats.classAreas.length === 0) {
                return {
                  mode,
                  status: 'unavailable',
                  code: 'GEE_INSUFFICIENT_CLASS_PIXELS',
                  message:
                    'Nenhum pixel válido foi retornado para esta camada.',
                };
              }
            }

            const renderImage = minimalIndices
              ? rawRenderImage
              : smoothForPreview(rawRenderImage, plotGeometry, {
                  categorical: isCategoricalRenderMode(mode),
                });
            const renderedPng = await renderVisualPngWithFallback({
              image: renderImage,
              fallbackImage: rawRenderImage,
              stats,
              mode,
              geometry: plotGeometry,
              areaHa: statsGeometry.fullAreaHa,
              fetchImpl,
              thumbSizes: packageThumbSizesToUse,
            });
            const tileUrlPromise = createGeeTileUrl(renderedPng.visual).catch((error) => {
              console.warn('[NDVI_GEE_TILE_SESSION_UNAVAILABLE]', {
                sceneId: selectedSceneId,
                mode,
                code: error?.code || 'gee_map_session_failed',
                message: error?.message || String(error),
              });
              return null;
            });
            const pngBuffer = renderedPng.buffer;
            attachPreviewColorBuckets(stats, pngBuffer, mode);
            const rasterValidation = validateRasterResult({
              image: pngBuffer,
              polygon,
              bounds: polygonToBounds(polygon),
              stats,
              mode,
              final: !isFastLikeResolution(resolutionKind),
            });
            if (!rasterValidation.ok) {
              const error = new Error(`Raster GEE rejeitado: ${rasterValidation.code}`);
              error.code = rasterValidation.code;
              error.status = 422;
              error.details = rasterValidation;
              throw error;
            }
            const previewUrl = await storeNdviPreviewPng({
              farmId,
              plotId,
              sceneId: selectedSceneId,
              imageDate: selectedImageDate,
              visualMode: mode,
              rendererVersion,
              buffer: pngBuffer,
            });
            const tileUrl = await tileUrlPromise;
            const agronomicStats = {
              ...stats,
              schema_version: 'ndvi_v3',
              ndvi_schema_version: 3,
              visual_mode: mode,
              resolution_kind: resolutionKind,
              resolutionKind,
              renderer_version: rendererVersion,
              available_visual_modes: visualModes(),
              bounds: polygonToBounds(polygon),
              provider: 'google_earth_engine',
              processing_engine: 'google_earth_engine',
              gee_render_scale_m: GEE_RENDER_SCALE_M,
              gee_thumb_size: renderedPng.thumbSize,
              gee_inner_buffer_m: statsGeometry.bufferAppliedM,
              gee_smoothing_radius_px: renderedPng.smoothingApplied
                ? numberFromEnv('GEE_SMOOTHING_RADIUS_PX', DEFAULT_SMOOTHING_RADIUS_PX)
                : 0,
              ...buildSpectralContractFields({
                mode,
                objective,
                maskStats,
                stats,
                rendererVersion,
              }),
        source_context: {
          dataset: DATASET,
          collectionId: DATASET,
          productLevel: 'L2A',
          redBand: 'B4',
          nirBand: 'B8',
          sclAvailable: true,
          usesUnclassifiedScl: true,
          cloudMaskVersion: CLOUD_MASK_VERSION,
          maskVersion: MASK_VERSION,
          algorithmVersion: ALGORITHM_VERSION,
          classificationVersion: CLASSIFICATION_VERSION,
          processingType: resolved.processingType,
          compositeStart: resolved.compositeStart,
          compositeEnd: resolved.compositeEnd,
          lookbackDaysUsed: resolved.lookbackDaysUsed,
          imageScore: resolved.imageScore,
          imageId: selectedSceneId,
          requestedSceneId: resolved.requestedSceneId || sceneId,
          sceneResolution: resolved.sceneResolution || 'date_search',
          acquisitionDate: selectedImageDate,
          requestedDate: requestedDate || imageDate || selectedImageDate,
          objective,
          nativeAnalysisScaleMeters: analysisScaleForMode(mode),
          ndviEngineVersion: rendererVersion,
                rasterWidth: renderedPng.thumbSize,
                rasterHeight: renderedPng.thumbSize,
                bboxRequested: polygonToBounds(polygon),
                bboxReturned: polygonToBounds(polygon),
                crs: 'EPSG:4326',
                resolutionMeters: GEE_RENDER_SCALE_M,
                fieldPolygonBounds: polygonToBounds(polygon),
                overlayBounds: polygonToBounds(polygon),
                validPixelCount: maskStats.validPixels,
                maskedPixelCount: maskStats.maskedPixels,
                sclExcludedPixelCount: maskStats.sclExcludedPixels,
                packageVersion: 'scene_band_package_v1',
                packageElapsedMs: Date.now() - startedAt,
              },
            };
            const layer = {
              scene_id: selectedSceneId,
              raster_validation: rasterValidation,
              layer_status: rasterValidation.layerStatus,
              resolution_kind: resolutionKind,
              provider: 'google_earth_engine',
              provider_used: 'google_earth_engine',
              source: 'gee_sentinel_2_l2a',
              processing_engine: 'google_earth_engine',
              image_date: selectedImageDate,
              cloud_coverage:
                cloudCoverage == null || Number.isNaN(Number(cloudCoverage))
                  ? null
                  : Number(cloudCoverage),
              resolution_m: 10,
              preview_url: previewUrl || (pngBuffer.length <= 900_000
                ? `data:image/png;base64,${pngBuffer.toString('base64')}`
                : null),
              tile_url: tileUrl,
              raster_url: null,
              raster_available: false,
              bounds: polygonToBounds(polygon),
              polygon_masked: true,
              status: previewUrl ? 'generated' : 'metadata_only',
              visual_mode: mode,
              available_visual_modes: visualModes(),
              contrast: stats.contrast,
              agronomic_stats_json: agronomicStats,
              ...stats,
            };
            const status = {
              status: 'ready',
              elapsedMs: Date.now() - modeStartedAt,
              preview: Boolean(layer.preview_url),
              metrics: {
                geeRenderMs: Date.now() - modeStartedAt,
                totalMs: Date.now() - modeStartedAt,
                mode,
              },
            };
            console.log(`[LayerBatch] ${mode} ready from single GEE package`, status);
            return { mode, layer, status };
          } catch (error) {
            const status = {
              status: error?.status === 422 ? 'unavailable' : 'failed',
              code: error?.code || 'gee_layer_render_failed',
              message: error?.message || String(error),
              elapsedMs: Date.now() - modeStartedAt,
            };
            console.warn(`[LayerBatch] ${mode} failed from single GEE package`, status);
            return { mode, layer: null, status };
          }
        },
      );
      for (const result of modeResults) {
        if (result?.layer) {
          layersByMode[result.mode] = result.layer;
        }
        if (result?.status) {
          statusesByMode[result.mode] = result.status;
        }
      }

      return {
        scene_id: selectedSceneId,
        package_version: 'scene_band_package_v1',
        resolution_kind: resolutionKind,
        provider: 'google_earth_engine',
        provider_used: 'google_earth_engine',
        modes: uniqueModes,
        layersByMode,
        statusesByMode,
        elapsedMs: Date.now() - startedAt,
        metrics: {
          totalMs: Date.now() - startedAt,
          geeQueryMs: Date.now() - startedAt,
        },
      };
    },
  };
}
