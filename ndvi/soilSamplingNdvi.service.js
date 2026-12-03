import { createHash, randomUUID } from 'node:crypto';
import NdviStatsService from './ndviStats.service.js';
import * as NdviResponseMapper from './ndviResponse.mapper.js';
import {
  assertCopernicusReady,
  assertGeeIfRequired,
  getNdviProviderStatus,
} from './ndviEnv.js';
import { isRecoverableProviderFailure } from './ndviImageryJobs.js';
import {
  createNdviTimingTrace,
  logGenerateFail,
  logGenerateOk,
  logGenerateStage,
  logGenerateStart,
  newNdviRequestId,
} from './ndviGenerateLogger.js';
import {
  buildFastCachePackageKey,
  buildFastCacheResponseMeta,
  enrichStatusesWithFastCacheArtifacts,
  hashPolygonForPackage,
} from './ndviFastCacheKey.js';
import { isPlaceholderPreviewUrl } from './ndviPngStats.js';
import {
  dedupeScenesByDate,
  enrichScenesFromLayers,
  formatSceneForApi,
  logScenesSummary,
  sortScenesForDisplay,
} from './ndviScenePipeline.js';
import {
  hasCoreRenderableNdviStats,
  invalidNdviStatsReason,
  isValidNdviLayerRow,
  isValidNdviStats,
  layerHasRaster,
} from './ndviValidity.js';
import { buildNdviTemporalIntelligence } from './ndviTemporalIntelligenceEngine.js';
import {
  layerMeetsContrastContract,
  resolveRequestedVisualMode,
  validateNdviContrastHttpResponse,
} from './ndviContrastHttpValidity.js';
import { assertVisualModeSupported } from './ndviVisualModeGate.js';
import { isCdseSurfaceCoverMode } from './ndviSurfaceCoverCore.js';
import { loadInternalGrid } from './ndviRasterStore.js';
import { RASTER_SCHEMA_NUM } from './ndviRasterSerializer.js';

const LAYER_PIPELINE_ALGORITHM_VERSION = 'layer_pipeline_v4_relative_contrast';

export function buildPackageInflightKey({
  persistGenerated = true,
  farmId,
  plotId,
  campaignId = null,
  sceneId,
  polygon,
  modes = [],
  resolutionKind = 'preview',
  objective = 'recommended',
  preferredProvider = null,
}) {
  const normalizedModes = [...new Set(
    (Array.isArray(modes) ? modes : [modes])
      .map((mode) => resolveRequestedVisualMode(mode))
      .filter(Boolean),
  )].sort();
  // fast/fastPreview/preview entregam o mesmo artefato progressivo ao mapa.
  // Uma chamada final permanece separada por exigir raster analítico.
  const resolutionKey = resolutionKind === 'final' ? 'final' : 'preview';
  return [
    persistGenerated ? 'stored' : 'spectral-only',
    farmId || '',
    plotId || '',
    campaignId || '',
    sceneId || '',
    hashPolygonForPackage(polygon),
    normalizedModes.join(','),
    resolutionKey,
    objective || 'recommended',
    String(preferredProvider || 'auto').toLowerCase(),
  ].join('|');
}

function normalizeImageDate(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const text = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  return text;
}

function imageDateFromSentinelSceneId(sceneId) {
  const text = String(sceneId || '').trim();
  const match = text.match(/MSIL2A_(\d{4})(\d{2})(\d{2})T/i);
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function resolveSceneAcquisitionDate({ sceneId, imageDate }) {
  const fromSceneId = imageDateFromSentinelSceneId(sceneId);
  const normalizedImageDate = normalizeImageDate(imageDate);
  return fromSceneId || normalizedImageDate;
}

const PACKAGE_MODE_PRIORITY = Object.freeze([
  'ndvi_contrast',
  'ndvi_absolute',
  'agronomic_classes',
  'ndvi_relative',
  'ndmi_water_stress',
  'ndre',
  'savi',
  'bsi_soil',
]);

function orderPackageModes(modes) {
  const priority = new Map(PACKAGE_MODE_PRIORITY.map((mode, index) => [mode, index]));
  return [...modes].sort((left, right) => {
    const leftPriority = priority.has(left) ? priority.get(left) : PACKAGE_MODE_PRIORITY.length;
    const rightPriority = priority.has(right) ? priority.get(right) : PACKAGE_MODE_PRIORITY.length;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    return String(left).localeCompare(String(right));
  });
}

export function cacheProviderMatchesPreference(cached, requireGeeProvider) {
  if (!requireGeeProvider) return true;
  const provider = String(
    cached?.provider || cached?.agronomic_stats?.provenance?.provider || '',
  ).toLowerCase();
  return provider === 'gee' || provider === 'google_earth_engine';
}

const buildScenePackageKey = buildFastCachePackageKey;

function num(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizePackageModeError(mode, error) {
  const rawCode = error?.code || 'layer_generation_failed';
  const rawMessage = error?.message || String(error);
  const status = error?.status === 422 ? 'unavailable' : 'failed';
  const out = {
    status,
    layerStatus: rawCode === 'INSUFFICIENT_COVERAGE'
      ? 'INSUFFICIENT_COVERAGE'
      : rawCode === 'INVALID_GEOMETRY' ? 'INVALID_GEOMETRY' : 'PROVIDER_ERROR',
    code: rawCode,
    message: rawMessage,
    sourceBands: sourceBandsForMode(mode),
    missingBands: Array.isArray(error?.details?.missingBands)
      ? error.details.missingBands
      : [],
  };

  if (rawCode === 'INSUFFICIENT_COVERAGE') {
    out.status = 'unavailable';
    out.message = 'Cena sem pixels válidos para gerar a camada. Escolha outra imagem.';
    return out;
  }
  if (rawCode === 'INVALID_GEOMETRY') {
    out.status = 'failed';
    out.message = 'Imagem desalinhada com o talhão; camada descartada.';
    return out;
  }

  if (
    rawCode === 'missingBands' ||
    rawCode === 'missing_bands' ||
    out.missingBands.length > 0
  ) {
    out.status = 'unavailable';
    if (mode === 'ndre') {
      out.code =
        /b8a/i.test(rawMessage) || out.missingBands.includes('B8A')
          ? 'missingBandB8A'
          : 'missingBandB05';
      out.message = /banda/i.test(rawMessage)
        ? rawMessage
        : 'Banda B05/B8A ausente para Red Edge.';
    } else if (mode === 'ndmi_water_stress') {
      out.code = 'missingBandB11';
      out.message = /banda/i.test(rawMessage)
        ? rawMessage
        : 'Banda B11 ausente para Umidade.';
    } else if (mode === 'bsi_soil') {
      out.code = 'missingRequiredSoilPlantBand';
      out.message = /banda/i.test(rawMessage)
        ? rawMessage
        : 'Banda B04/B08/B11 ausente para Solo/Palhada.';
    } else if (mode === 'post_harvest_cover') {
      out.code = 'postHarvestCoverUnavailable';
      out.message = /banda|pixel|swir|b12/i.test(rawMessage)
        ? rawMessage
        : 'Cobertura pós-colheita indisponível: a cena não tem evidência espectral suficiente (NIR+SWIR+Red Edge).';
    }
  } else if (
    rawCode === 'GEE_INSUFFICIENT_CLASS_PIXELS' ||
    rawCode === 'gee_insufficient_class_pixels'
  ) {
    out.status = 'unavailable';
    out.code = 'GEE_INSUFFICIENT_CLASS_PIXELS';
    out.message =
      rawMessage ||
      'Nenhum pixel válido para classificação de cobertura nesta cena.';
  } else if (rawCode === 'GEE_INDEX_UNAVAILABLE' || rawCode === 'gee_index_unavailable') {
    out.status = 'unavailable';
    out.code = 'GEE_INDEX_UNAVAILABLE';
    out.message =
      rawMessage || 'Índice de cobertura indisponível nesta cena.';
  } else if (rawCode === 'NDVI_PROVIDER_ERROR' || rawCode === 'ndvi_provider_error') {
    if (mode === 'ndre') {
      out.code = 'redEdgeProviderError';
      out.message = rawMessage.includes('NDVI')
        ? 'Não foi possível gerar Red Edge/NDRE no provedor de imagens.'
        : rawMessage;
    } else if (mode === 'ndmi_water_stress') {
      out.code = 'moistureProviderError';
      out.message = rawMessage.includes('NDVI')
        ? 'Não foi possível gerar Umidade/NDMI no provedor de imagens.'
        : rawMessage;
    } else if (mode === 'bsi_soil') {
      out.code = 'soilPlantProviderError';
      out.message = rawMessage.includes('NDVI')
        ? 'Não foi possível gerar Solo/Palhada no provedor de imagens.'
        : rawMessage;
    } else {
      out.code = 'ndviProviderError';
    }
  }

  return out;
}

function sourceBandsForMode(mode) {
  switch (mode) {
    case 'ndmi_water_stress':
      return ['B08', 'B11'];
    case 'ndre':
      return ['B8A', 'B05'];
    case 'bsi_soil':
    case 'soil_cover_classification':
      return ['B04', 'B08', 'B11'];
    case 'post_harvest_cover':
      return ['B02', 'B04', 'B05', 'B08', 'B8A', 'B11', 'B12'];
    case 'senescence_desiccation':
      return ['B04', 'B05', 'B08', 'B8A'];
    case 'ndvi_contrast':
    case 'ndvi_absolute':
    case 'ndvi_relative':
    case 'agronomic_classes':
    default:
      return ['B04', 'B08'];
  }
}

/** União mínima de bandas para os modos pedidos (+ SCL). */
function bandsRequestedForModes(modes = []) {
  const set = new Set(['SCL']);
  for (const mode of modes) {
    for (const band of sourceBandsForMode(mode)) {
      set.add(band);
    }
  }
  return [...set];
}

function resolvePackageStatus(layersByMode = {}, statusesByMode = {}) {
  const readyCount = Object.keys(layersByMode).length;
  const statuses = Object.values(statusesByMode);
  const failedCount = statuses.filter((status) => status?.status === 'failed').length;
  const unavailableCount = statuses.filter(
    (status) => status?.status === 'unavailable',
  ).length;
  if (readyCount > 0 && failedCount === 0 && unavailableCount === 0) return 'ready';
  if (readyCount > 0) return 'partial';
  if (unavailableCount > 0 && failedCount === 0) return 'unavailable';
  if (failedCount > 0) return 'failed';
  return 'failed';
}

class SoilSamplingNdviService {
  constructor({ repository, catalogClient, processClient, authClient, geeClient = null }) {
    this.repository = repository;
    this.catalogClient = catalogClient;
    this.processClient = processClient;
    this.authClient = authClient;
    this.geeClient = geeClient;
    this.packageInflight = new Map();
  }

  /**
   * GEE só com opt-in no servidor + credenciais.
   * preferredProvider do app (plano):
   * - 'copernicus' → nunca usa GEE nesta request
   * - 'gee' → usa GEE se disponível; senão CDSE
   * - null → segue env NDVI_PROVIDER
   */
  _geeReady({ packageMode = false, preferredProvider = null } = {}) {
    const requested = String(preferredProvider || '').toLowerCase();
    if (
      requested === 'copernicus' ||
      requested === 'copernicus_dataspace'
    ) {
      return false;
    }

    const providerStatus = getNdviProviderStatus();
    if (!this.geeClient?.isImplemented?.()) return false;
    if (!providerStatus.gee_configured) return false;

    // Plano pago pediu GEE: basta GEE estar habilitado/configurado no servidor.
    if (requested === 'gee' || requested === 'google_earth_engine') {
      return Boolean(
        providerStatus.gee_usage_allowed || providerStatus.gee_enabled,
      );
    }

    const envPreferred = packageMode
      ? providerStatus.gee_package_preferred
      : providerStatus.gee_primary;
    return Boolean(envPreferred);
  }

  _assertExplicitGeeReady(preferredProvider) {
    const requested = String(preferredProvider || '').toLowerCase();
    if (requested !== 'gee' && requested !== 'google_earth_engine') return;
    if (this._geeReady({ packageMode: true, preferredProvider })) return;
    assertGeeIfRequired();
    const err = new Error('Google Earth Engine solicitado, mas o engine não foi inicializado.');
    err.code = 'gee_engine_unavailable';
    err.status = 503;
    throw err;
  }

  _logRequest(meta) {
    const bbox = meta.polygon ? this.catalogClient.polygonToBbox(meta.polygon) : null;
    console.log(
      `ℹ️ [NDVI] request op=${meta.op} plotId=${meta.plotId} farmId=${meta.farmId} ` +
        `campaignId=${meta.campaignId || '-'} start=${meta.startDate || '-'} ` +
        `end=${meta.endDate || '-'} max_cloud=${meta.maxCloud ?? 20}` +
        (bbox ? ` bbox=${bbox.join(',')}` : ''),
    );
  }

  async _tryEnsureSchema(context = 'ndvi') {
    try {
      await this.repository.ensureSchema();
      return true;
    } catch (error) {
      console.warn(`⚠️ [NDVI] ensureSchema indisponível (${context}): ${error.message}`);
      return false;
    }
  }

  _hasRenderableAssets(assets) {
    if (isPlaceholderPreviewUrl(assets?.preview_url)) return false;
    return Boolean(assets?.preview_url || assets?.tile_url || assets?.raster_url);
  }

  _isLayerResponseReady(row) {
    return isValidNdviLayerRow(row);
  }

  _assertReadyLayerOrThrow(mapped, meta) {
    if (this._isLayerResponseReady(mapped)) return;
    throw this._error(
      'NDVI não foi calculado com estatísticas válidas.',
      'ndvi_not_computed',
      422,
      {
        plotId: meta.plotId,
        sceneId: meta.sceneId,
        preview: mapped?.preview_url ? 'yes' : 'no',
        ndviMean: mapped?.ndvi_mean,
      },
    );
  }

  _buildEphemeralLayerRow({
    layerId,
    farmId,
    plotId,
    campaignId,
    targetSceneId,
    targetDate,
    targetCloud,
    layerStatus,
    stats,
    assets,
    bounds = null,
    requestedVisualMode = 'ndvi_contrast',
  }) {
    return {
      id: layerId,
      scene_id: String(targetSceneId),
      farm_id: String(farmId),
      plot_id: String(plotId),
      campaign_id: campaignId != null ? String(campaignId) : null,
      source: 'sentinel_2_l2a',
      image_date: targetDate,
      cloud_coverage: targetCloud,
      resolution_m: assets?.provenance?.resolutionM ?? 10,
      ...stats,
      visual_mode: assets?.visual_mode ?? requestedVisualMode,
      schema_version: 'ndvi_v3',
      ndvi_schema_version: 3,
      is_legacy_schema: false,
      agronomic_stats: {
        ...stats,
        schema_version: 'ndvi_v3',
        ndvi_schema_version: 3,
        contrast: assets?.contrast ?? stats?.contrast,
        classes: assets?.classes ?? stats?.classes,
        visual_mode: assets?.visual_mode ?? requestedVisualMode,
        bounds,
        provenance: assets?.provenance ?? null,
        layer_status: assets?.layer_status ?? 'PROVIDER_ERROR',
        validPixelCoveragePct: assets?.raster_validation?.validPixelCoveragePct ?? null,
        renderer_version: assets?.contrast?.rendererVersion ?? null,
        spatial_metrics: assets?.spatial_metrics ?? stats?.spatial_metrics,
        zones: assets?.zones ?? stats?.zones ?? [],
        raster_available: assets?.raster_available ?? false,
        raster_format: assets?.raster_format ?? null,
        raster_bands: assets?.raster_bands ?? [],
        raster_bounds: assets?.raster_bounds ?? bounds,
        raster_resolution_m: assets?.raster_resolution_m ?? assets?.provenance?.resolutionM ?? 10,
      },
      preview_url: assets.preview_url ?? null,
      tile_url: assets.tile_url ?? null,
      raster_url: assets.raster_url ?? null,
      is_active: false,
      status: layerStatus,
    };
  }

  _boundsFromPolygon(polygon) {
    const bbox = this.catalogClient.polygonToBbox?.(polygon);
    if (!Array.isArray(bbox) || bbox.length < 4) return null;
    return {
      west: Number(bbox[0]),
      south: Number(bbox[1]),
      east: Number(bbox[2]),
      north: Number(bbox[3]),
    };
  }

  _cacheMatchesRequest(row, { polygon, sceneId, mode, resolutionKind = 'final' }) {
    const ag = row?.agronomic_stats ?? {};
    const provenance = ag.provenance;
    const expectedBounds = this._boundsFromPolygon(polygon);
    if (!provenance || ag.layer_status !== 'FINAL_READY' ||
        provenance.polygonHash !== hashPolygonForPackage(polygon) ||
        provenance.sceneId !== String(sceneId) || provenance.mode !== mode ||
        (row.provider && provenance.provider !== row.provider) ||
        (row.image_date && provenance.acquisitionDate !== normalizeImageDate(row.image_date)) ||
        !Number.isFinite(Number(provenance.resolutionM)) ||
        provenance.resolutionKind !== resolutionKind ||
        provenance.algorithmVersion !== LAYER_PIPELINE_ALGORITHM_VERSION ||
        !(Number(ag.validPixelCoveragePct) > 0) || !expectedBounds) return false;
    return ['west', 'south', 'east', 'north'].every((key) =>
      Math.abs(Number(provenance.bounds?.[key]) - expectedBounds[key]) < 1e-8 &&
      Math.abs(Number(ag.bounds?.[key]) - Number(provenance.bounds?.[key])) < 1e-8);
  }

  _mergeMappedLayerFromAssets(mapped, assets, { polygon, requestedVisualMode }) {
    if (!mapped) return mapped;
    // Raster and bounds are one artifact. Never stamp a cached image with
    // bounds from the current request.
    const bounds = assets?.bounds ?? mapped.bounds;
    const contrast = assets?.contrast ?? mapped.contrast;
    const visualMode =
      assets?.visual_mode ?? mapped.visual_mode ?? requestedVisualMode;

    mapped.visual_mode = visualMode;
    mapped.visualMode = visualMode;
    if (requestedVisualMode === 'ndvi_contrast' && assets) {
      mapped.schema_version = 'ndvi_v3';
      mapped.schemaVersion = 'ndvi_v3';
      mapped.ndvi_schema_version = 3;
      mapped.ndviSchemaVersion = 3;
      mapped.is_legacy_schema = false;
      mapped.isLegacySchema = false;
      mapped.isLegacy = false;
      mapped.status = 'ready';
    }
    if (contrast) mapped.contrast = contrast;
    if (bounds) {
      mapped.bounds = bounds;
      mapped.preview_bounds = bounds;
      mapped.bbox = [bounds.west, bounds.south, bounds.east, bounds.north];
    }
    if (assets?.available_visual_modes) {
      mapped.available_visual_modes = assets.available_visual_modes;
    }
    if (assets?.colormap_mode) mapped.colormap_mode = assets.colormap_mode;
    if (assets?.processing_engine) {
      mapped.processing_engine = assets.processing_engine;
    }
    mapped.provider_used = assets?.provider_used ?? assets?.provider ?? mapped.provider;
    if (assets?.classes) mapped.classes = assets.classes;
    if (assets?.stats) mapped.stats = { ...mapped.stats, ...assets.stats, contrast };
    return mapped;
  }

  _assertContrastContractOrThrow(mapped, meta, { requestedVisualMode, polygon }) {
    const validation = validateNdviContrastHttpResponse(mapped, requestedVisualMode, {
      requestBounds: this._boundsFromPolygon(polygon),
    });
    if (validation.ok) return;
    throw this._error(
      'NDVI contrastado não foi gerado com contrato v3 completo.',
      'ndvi_contrast_not_computed',
      422,
      {
        plotId: meta.plotId,
        sceneId: meta.sceneId,
        requestedVisualMode,
        resultVisualMode: validation.resultVisualMode,
        schemaVersion: validation.schemaVersion,
        schemaOk: validation.schemaOk,
        isLegacy: validation.legacy,
        hasPreview: validation.hasPreview,
        hasContrast: validation.hasContrast,
        hasBounds: validation.hasBounds,
        boundsMatchRequest: validation.boundsMatchRequest,
        p5: validation.contrast?.p5 ?? null,
        p50: validation.contrast?.p50 ?? null,
        p95: validation.contrast?.p95 ?? null,
      },
    );
  }

  async searchScenes({
    includeSavedLayers = true,
    farmId,
    plotId,
    campaignId,
    polygon,
    startDate,
    endDate,
    maxCloud = 20,
    preferredProvider = null,
  }) {
    this._assertExplicitGeeReady(preferredProvider);
    this._requireScope({ farmId, plotId });
    if (!startDate || !endDate) {
      throw this._error('Período inválido para busca NDVI', 'invalid_date_range', 400);
    }
    if (!polygon || polygon.type !== 'Polygon') {
      throw this._error('Polígono do talhão é obrigatório', 'plot_polygon_missing', 400);
    }

    this._logRequest({
      op: 'searchScenes',
      farmId,
      plotId,
      campaignId,
      polygon,
      startDate,
      endDate,
      maxCloud,
    });

    const started = Date.now();
    if (includeSavedLayers) await this._tryEnsureSchema('searchScenes');

    // Com GEE disponível (pacote ou primary), busca GEE primeiro: o STAC
    // Copernicus tem timeout frequente e o app corta a espera em ~55s.
    const requested = String(preferredProvider || '').toLowerCase();
    const geeSearchReady =
      this._geeReady({ packageMode: true, preferredProvider }) ||
      this._geeReady({ preferredProvider });
    const forceCopernicus =
      requested === 'copernicus' || requested === 'copernicus_dataspace';
    const preferGeeSearch = geeSearchReady && !forceCopernicus;

    let rawScenes;
    let scenesProvider = 'copernicus_dataspace';
    let lastSearchError = null;

    const tryGeeSearch = async () => {
      if (!geeSearchReady) return null;
      try {
        const scenes = await this.geeClient.searchScenes({
          polygon,
          startDate,
          endDate,
          maxCloud,
        });
        scenesProvider = 'google_earth_engine';
        return scenes;
      } catch (error) {
        lastSearchError = error;
        if (!isRecoverableProviderFailure(error)) throw error;
        console.warn(
          `⚠️ [NDVI] GEE search falhou: ${error?.message || error}`,
        );
        return null;
      }
    };

    const tryCopernicusSearch = async () => {
      try {
    const scenes = await this.catalogClient.searchSentinelScenes({
      polygon,
      startDate,
      endDate,
      maxCloud,
    });
        scenesProvider = 'copernicus_dataspace';
        return scenes;
      } catch (error) {
        lastSearchError = error;
        console.warn(
          `⚠️ [NDVI] Copernicus search falhou: ${error?.message || error}`,
        );
        return null;
      }
    };

    if (preferGeeSearch) {
      rawScenes = await tryGeeSearch();
      if (!rawScenes) {
        rawScenes = await tryCopernicusSearch();
      }
    } else {
      rawScenes = await tryCopernicusSearch();
      if (!rawScenes) {
        rawScenes = await tryGeeSearch();
      }
    }

    if (!rawScenes) {
      throw this._providerError(
        lastSearchError ||
          new Error('Nenhum provedor NDVI respondeu na busca de cenas'),
        'Falha ao buscar cenas Sentinel no provedor NDVI',
      );
    }

    let layers = [];
    try {
      if (includeSavedLayers) layers = await this.repository.listByPlot({ farmId, plotId });
    } catch (layerError) {
      console.warn(
        `⚠️ [NDVI] listByPlot ignorado plotId=${plotId}: ${layerError.message}`,
      );
    }

    const deduped = dedupeScenesByDate(rawScenes);
    const enriched = enrichScenesFromLayers(deduped, layers);
    const sorted = sortScenesForDisplay(enriched);
    const scenes = sorted.map((scene) => formatSceneForApi(scene));

    logScenesSummary({ plotId, farmId, scenes });

    console.log(
      `✅ [NDVI] searchScenes plotId=${plotId} raw=${rawScenes.length} ` +
        `deduped=${scenes.length} provider=${scenesProvider} elapsedMs=${Date.now() - started}`,
    );
    return scenes;
  }

  async listPlotLayers({ farmId, plotId }) {
    this._requireScope({ farmId, plotId });
    await this.repository.ensureSchema();
    const rows = await this.repository.listByPlot({ farmId, plotId });
    const temporal = buildNdviTemporalIntelligence(
      rows.map((row) => ({
        ...row,
        ...(row.agronomic_stats || {}),
      })),
    );
    return rows
      .map((row) =>
        NdviResponseMapper.mapLayer({
          ...row,
          agronomic_stats: {
            ...(row.agronomic_stats || {}),
            temporal_intelligence: temporal,
          },
        }),
      )
      .filter(Boolean);
  }

  async listScenes({ farmId, plotId, startDate, endDate, maxCloud, polygon = null }) {
    if (!polygon) {
      console.warn(
        `⚠️ [NDVI] listScenes sem polygon plotId=${plotId} — use POST /scenes/search`,
      );
      return [];
    }
    return this.searchScenes({
      farmId,
      plotId,
      campaignId: 'legacy',
      polygon,
      startDate,
      endDate,
      maxCloud,
    });
  }

  async _persistGeneratedLayer({
    dbReady,
    farmId,
    plotId,
    campaignId,
    targetSceneId,
    targetDate,
    targetCloud,
    assets,
    stats,
    layerStatus,
    polygon,
    requestedVisualMode,
    meta,
    stage = 'persist',
  }) {
    const layerId = randomUUID();
    const plotBounds = this._boundsFromPolygon(polygon);
    if (!plotBounds) {
      throw this._error(
        'Bounds do talhão não puderam ser calculados a partir do polígono.',
        'invalid_polygon_bounds',
        422,
        { plotId, sceneId: targetSceneId },
      );
    }
    const imageBounds = assets.bounds;
    const sameBounds = (left, right) => left && right &&
      ['west', 'south', 'east', 'north'].every((key) =>
        Number.isFinite(Number(left[key])) &&
        Math.abs(Number(left[key]) - Number(right[key])) < 1e-8);
    if (!sameBounds(imageBounds, plotBounds) ||
        (assets.raster_bounds && !sameBounds(assets.raster_bounds, imageBounds))) {
      throw this._error('Bounds do raster não correspondem ao talhão.',
        'INVALID_GEOMETRY', 422, { plotId, sceneId: targetSceneId });
    }
    const rasterValidation = assets.raster_validation ?? null;
    if (!rasterValidation?.ok ||
        !(Number(rasterValidation.validPixelCoveragePct) > 0)) {
      throw this._error(
        'Raster sem validação de geometria e cobertura; escolha outra cena.',
        rasterValidation?.code ?? 'raster_validation_missing',
        422,
        { plotId, sceneId: targetSceneId, rasterValidation },
      );
    }
    const resolutionKind = assets.resolution_kind ?? 'preview';
    const effectiveLayerStatus = ['fast', 'fastPreview'].includes(resolutionKind)
      ? 'PREVIEW_READY'
      : (rasterValidation?.layerStatus ?? assets.layer_status ?? 'PROVIDER_ERROR');
    const nativeResolutionM = Number(
      assets.source_context?.nativeAnalysisScaleMeters ??
      assets.sourceContext?.nativeAnalysisScaleMeters ??
      assets.raster_resolution_m ??
      (['ndre', 'ndmi_water_stress', 'bsi_soil', 'post_harvest_cover']
        .includes(requestedVisualMode) ? 20 : 10),
    );
    const rawCrs = assets.crs ??
      assets.source_context?.crs ??
      assets.sourceContext?.crs ??
      assets.stats?.source_context?.crs ??
      assets.stats?.sourceContext?.crs ??
      null;
    const canonicalCrs = String(rawCrs || '').endsWith('/4326')
      ? 'EPSG:4326'
      : (rawCrs ? String(rawCrs) : null);
    const provenance = {
      sceneId: String(targetSceneId),
      acquisitionDate: normalizeImageDate(targetDate),
      provider: assets.provider ?? 'copernicus_dataspace',
      mode: assets.visual_mode ?? requestedVisualMode,
      algorithmVersion: LAYER_PIPELINE_ALGORITHM_VERSION,
      sourceAlgorithmVersion: assets.algorithmVersion ??
        assets.source_context?.algorithmVersion ??
        assets.sourceContext?.algorithmVersion ??
        assets.rendererVersion ?? assets.renderer_version ?? null,
      resolutionKind,
      resolutionM: nativeResolutionM,
      crs: canonicalCrs,
      polygonHash: hashPolygonForPackage(polygon),
      bounds: imageBounds,
      validPixelCoveragePct: rasterValidation?.validPixelCoveragePct ?? null,
    };
    assets.provenance = provenance;
    assets.layer_status = effectiveLayerStatus;
    let saved = null;

    if (dbReady) {
      try {
        saved = await this.repository.upsertLayer({
          id: layerId,
          scene_id: String(targetSceneId),
          farm_id: farmId,
          plot_id: plotId,
          campaign_id: campaignId,
          source: assets.source || 'sentinel-2_l2a',
          image_date: targetDate,
          cloud_coverage: targetCloud,
          resolution_m: nativeResolutionM,
          ...stats,
          agronomic_stats: {
            ...stats,
            schema_version: 'ndvi_v3',
            ndvi_schema_version: 3,
            contrast: assets.contrast ?? stats.contrast,
            classes: assets.classes ?? stats.classes,
            visual_mode: assets.visual_mode ?? requestedVisualMode,
            bounds: imageBounds,
            provenance,
            layer_status: effectiveLayerStatus,
            validPixelCoveragePct: rasterValidation?.validPixelCoveragePct ?? null,
            renderer_version:
              assets?.rendererVersion ??
              assets?.renderer_version ??
              assets?.contrast?.rendererVersion ??
              null,
            zones: assets.zones ?? stats.zones ?? [],
            spatial_metrics: assets.spatial_metrics ?? stats.spatial_metrics,
            rendering: assets.rendering ?? stats.rendering,
            diagnosis: assets.diagnosis ?? stats.diagnosis ?? null,
            legend: assets.legend ?? stats.legend ?? null,
            sourceContext: assets.sourceContext ?? stats.sourceContext ?? null,
            source_context: assets.source_context ?? stats.source_context ?? null,
            cacheHit: assets.cacheHit ?? assets.cache_hit ?? false,
            cacheTag: assets.cacheTag ?? assets.cache_tag ?? null,
            generatedAt: assets.generatedAt ?? assets.generated_at ?? null,
            raster_available: assets.raster_available ?? false,
            raster_format: assets.raster_format ?? null,
            raster_bands: assets.raster_bands ?? [],
            raster_bounds: assets.raster_bounds ?? imageBounds,
            raster_resolution_m: assets.raster_resolution_m ?? nativeResolutionM,
            raster_storage_key: assets.raster_storage_key ?? null,
            raster_storage_provider: assets.raster_storage_provider ?? null,
            raster_schema_version: assets.raster_schema_version ?? null,
          },
          schema_version: 'ndvi_v3',
          ndvi_schema_version: 3,
          is_legacy_schema: false,
          visual_mode: assets.visual_mode ?? requestedVisualMode,
          processing_engine: assets.processing_engine ?? 'copernicus_process_api',
          provider: assets.provider ?? 'copernicus_dataspace',
          preview_url: assets.preview_url,
          tile_url: assets.tile_url,
          raster_url: assets.raster_url ?? null,
          raster_format: assets.raster_format ?? null,
          raster_bands: assets.raster_bands ?? [],
          raster_bounds: assets.raster_bounds ?? imageBounds,
          raster_resolution_m: assets.raster_resolution_m ?? nativeResolutionM,
          raster_available: assets.raster_available ?? false,
          raster_storage_key: assets.raster_storage_key ?? null,
          raster_storage_provider: assets.raster_storage_provider ?? null,
          raster_schema_version: assets.raster_schema_version ?? null,
          is_active: false,
          status: layerStatus,
        });
      } catch (persistError) {
        console.error(
          `❌ [NDVI] upsertLayer plotId=${plotId} sceneId=${targetSceneId}: ${persistError.message}`,
        );
        if (this._hasRenderableAssets(assets)) {
          console.warn(
            `⚠️ [NDVI] retornando camada efêmera (persist falhou) plotId=${plotId}`,
          );
          saved = this._buildEphemeralLayerRow({
            layerId,
            farmId,
            plotId,
            campaignId,
            targetSceneId,
            targetDate,
            targetCloud,
            layerStatus,
            stats,
            assets,
            bounds: imageBounds,
            requestedVisualMode,
          });
        } else {
          throw this._error(
            'Não foi possível salvar a camada NDVI no banco',
            'layer_persist_failed',
            503,
            {
              stage,
              pg_code: persistError.code,
              hint: persistError.hint,
            },
          );
        }
      }
    } else if (this._hasRenderableAssets(assets)) {
      console.warn(
        `⚠️ [NDVI] retornando camada efêmera (banco indisponível) plotId=${plotId}`,
      );
      saved = this._buildEphemeralLayerRow({
        layerId,
        farmId,
        plotId,
        campaignId,
        targetSceneId,
        targetDate,
        targetCloud,
        layerStatus,
        stats,
        assets,
        bounds: imageBounds,
        requestedVisualMode,
      });
    } else {
      throw this._error(
        'Banco NDVI indisponível e nenhuma imagem foi gerada pelo provedor',
        'ndvi_database_unavailable',
        503,
        { stage },
      );
    }

    let mapped = NdviResponseMapper.mapLayer(saved);
    if (!mapped) {
      throw this._error(
        'Camada NDVI salva mas resposta inválida',
        'invalid_layer_response',
        500,
        { stage, layer_id: saved?.id },
      );
    }

    mapped = this._mergeMappedLayerFromAssets(mapped, assets, {
      polygon,
      requestedVisualMode,
    });

    this._assertReadyLayerOrThrow(mapped, meta);
    this._assertContrastContractOrThrow(mapped, meta, {
      requestedVisualMode,
      polygon,
    });
    return mapped;
  }

  async _readCachedPackageLayers({
    dbReady,
    farmId,
    plotId,
    imageDate,
    sceneId,
    maxCloud,
    polygon,
    modes,
    resolutionKind,
    requireGeeProvider = false,
  }) {
    const layersByMode = {};
    const statusesByMode = {};
    if (!dbReady || !this.repository?.findRecentCache) {
      return { layersByMode, statusesByMode };
    }

    for (const mode of modes) {
      const startedAt = Date.now();
      console.log('[NDVI] render cache lookup', {
        plotId,
        sceneId,
        mode,
      });
      try {
        const cached = await this.repository.findRecentCache({
          farmId,
          plotId,
          imageDate,
          sceneId,
          maxCloud,
          visualMode: mode,
        });
        const providerMatches = cacheProviderMatchesPreference(cached, requireGeeProvider);
        if (!cached || !providerMatches || !isValidNdviLayerRow(cached) ||
            !this._cacheMatchesRequest(cached, { polygon, sceneId, mode, resolutionKind })) {
          console.log('[NDVI] render cache miss', {
            plotId,
            sceneId,
            mode,
            reason: !cached ? 'not_found' :
              !providerMatches ? 'provider_mismatch' : invalidNdviStatsReason(cached),
          });
          continue;
        }
        let mapped = NdviResponseMapper.mapLayer(cached);
        const contractOk = layerMeetsContrastContract(mapped, mode, {
          requestBounds: this._boundsFromPolygon(polygon),
        });
        if (!contractOk) {
          console.log('[NDVI] render cache miss', {
            plotId,
            sceneId,
            mode,
            reason: 'contract_mismatch',
          });
          continue;
        }
        mapped = this._mergeMappedLayerFromAssets(mapped, null, {
          polygon,
          requestedVisualMode: mode,
        });
        layersByMode[mode] = mapped;
        statusesByMode[mode] = {
          status: 'ready',
          layerStatus: mapped.layerStatus,
          layerResultId: mapped.layerResultId,
          elapsedMs: Date.now() - startedAt,
          preview: Boolean(mapped?.preview_url || mapped?.previewUrl),
          source: 'render_cache',
          sourceBands: sourceBandsForMode(mode),
        };
        console.log(`[NDVI_LAYER] READY mode=${mode}`, statusesByMode[mode]);
        console.log('[NDVI] render cache hit', {
          plotId,
          sceneId,
          mode,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (error) {
        console.warn('[NDVI] render cache lookup failed', {
          plotId,
          sceneId,
          mode,
          message: error?.message || String(error),
        });
      }
    }

    return { layersByMode, statusesByMode };
  }

  _finalizeGeneratePackageResponse(
    payload,
    {
      packageCacheKey,
      timing = null,
      fromCache = false,
      geeInvoked = false,
    } = {},
  ) {
    const key = packageCacheKey || payload.packageCacheKey;
    const { artifactStates, statusesByMode } = enrichStatusesWithFastCacheArtifacts({
      statusesByMode: { ...(payload.statusesByMode || {}) },
      layersByMode: payload.layersByMode || {},
      packageCacheKey: key,
    });
    const fastCache = buildFastCacheResponseMeta({
      packageCacheKey: key,
      artifactStates,
      fromCache,
      geeInvoked,
      totalMs: payload.elapsedMs ?? timing?.elapsedMs?.() ?? 0,
      requestId: timing?.requestId ?? null,
    });
    if (fromCache) {
      console.log('[NDVI_FASTCACHE_HIT]', {
        packageCacheKey: key,
        modes: Object.keys(payload.layersByMode || {}),
        artifactStates,
        totalMs: fastCache.totalMs,
      });
    }
    if (timing?.fastCacheSummary) {
      timing.fastCacheSummary({
        fromCache,
        geeInvoked,
        finalStatus: fromCache ? 'cache_hit' : 'done',
        artifactStates,
      });
    }
    return {
      ...payload,
      packageCacheKey: key,
      statusesByMode,
      fastCache,
    };
  }

  async generateLayerPackage(params) {
    const key = buildPackageInflightKey(params);
    const active = this.packageInflight.get(key);
    if (active) {
      console.info('[NDVI_PACKAGE_INFLIGHT_HIT]', {
        plotId: params.plotId,
        sceneId: params.sceneId,
        modes: params.modes,
      });
      return active;
    }
    const request = this._generateLayerPackageOnce(params);
    this.packageInflight.set(key, request);
    try {
      return await request;
    } finally {
      if (this.packageInflight.get(key) === request) {
        this.packageInflight.delete(key);
      }
    }
  }

  async _generateLayerPackageOnce({
    persistGenerated = true,
    farmId,
    plotId,
    campaignId = null,
    sceneId,
    polygon,
    imageDate,
    cloudCoverage = null,
    startDate = null,
    endDate = null,
    maxCloud = null,
    colormapMode = 'auto',
    modes = null,
    resolutionKind = 'preview',
    force = false,
    objective = 'recommended',
    preferredProvider = null,
  }) {
    this._assertExplicitGeeReady(preferredProvider);
    const defaultModes = [
      'ndvi_contrast',
      'ndvi_absolute',
      'agronomic_classes',
      'ndvi_relative',
      'ndmi_water_stress',
      'ndre',
      'savi',
      'bsi_soil',
      'post_harvest_cover',
    ];
    const requestedModes = Array.isArray(modes) && modes.length
      ? modes.map((mode) => resolveRequestedVisualMode(mode)).filter(Boolean)
      : defaultModes;
    // A prévia rápida deve renderizar somente o modo solicitado. Forçar
    // absoluto + contraste aqui desativava o plano mínimo do GEE (uma camada)
    // e duplicava reducers, persistência e transferência antes do primeiro
    // mapa colorido aparecer no app.
    const uniqueModes = orderPackageModes([...new Set(requestedModes)]);
    const startedAt = Date.now();
    const layersByMode = {};
    const statusesByMode = {};
    const bandsRequested = bandsRequestedForModes(uniqueModes);
    const timing = createNdviTimingTrace({
      requestId: newNdviRequestId('pkg'),
      plotId,
      sceneId,
      farmId,
      mode: uniqueModes.join(','),
      source: 'generatePackage',
    });
    timing.mark('request_started', {
      modes: uniqueModes.join(','),
      bands: bandsRequested.join(','),
      force: Boolean(force),
    });

    const providerStatus = getNdviProviderStatus();
    const requestedProvider = String(preferredProvider || '').toLowerCase();
    const explicitlyRequestedGee =
      requestedProvider === 'gee' || requestedProvider === 'google_earth_engine';
    const requireGeeProvider = explicitlyRequestedGee &&
      this._geeReady({ packageMode: true, preferredProvider });
    console.log('[NDVI_PACKAGE_BACKEND_START]', {
      farmId,
      plotId,
      sceneId,
      imageDate,
      polygonValid: Boolean(polygon && polygon.type === 'Polygon'),
      modes: uniqueModes,
      bandsRequested,
      force,
      provider: {
        ndviProvider: providerStatus.ndvi_provider,
        packageProvider: providerStatus.package_provider,
        geePackagePreferred: providerStatus.gee_package_preferred,
        geeReady: this._geeReady({ packageMode: true, preferredProvider }),
      },
    });
    console.log('[Package] generate-package request', {
      field: plotId,
      scene: sceneId,
      resolution: resolutionKind || 'preview',
      expectedBands: bandsRequested,
      modes: uniqueModes,
    });

    this._requireScope({ farmId, plotId });
    if (!polygon || polygon.type !== 'Polygon') {
      throw this._error('Talhão sem polígono válido', 'plot_polygon_missing', 400);
    }
    const dbReady = persistGenerated && await this._tryEnsureSchema('generateLayerPackage');
    const normalizedImageDate = normalizeImageDate(imageDate);
    const effectiveImageDate = resolveSceneAcquisitionDate({ sceneId, imageDate });
    if (effectiveImageDate && normalizedImageDate && effectiveImageDate !== normalizedImageDate) {
      console.warn('[NDVI_PACKAGE_DATE_MISMATCH]', {
        sceneId,
        requestImageDate: normalizedImageDate,
        effectiveImageDate,
      });
    }
    const polygonHash = hashPolygonForPackage(polygon);
    const packageCacheKey = buildScenePackageKey({
      farmId,
      plotId,
      sceneId,
      acquisitionDate: effectiveImageDate || normalizedImageDate,
      polygonHash,
      resolutionKind,
      cloudMaskVersion: 'cloud_score_plus_v1',
      rendererVersion: 'spectral_objective_v1',
      objective: objective || 'recommended',
      requestedDate: normalizedImageDate || effectiveImageDate,
    });
    console.log('[NDVI] CACHE_PACKAGE_LOOKUP', {
      key: packageCacheKey,
      sceneId,
      plotId,
      modes: uniqueModes,
    });
    const cachedPackage = force ? { layersByMode: {}, statusesByMode: {} } : await this._readCachedPackageLayers({
      dbReady,
      farmId,
      plotId,
      imageDate: effectiveImageDate || normalizedImageDate || imageDate,
      sceneId,
      maxCloud,
      polygon,
      modes: uniqueModes,
      resolutionKind,
      requireGeeProvider,
    });
    Object.assign(layersByMode, cachedPackage.layersByMode);
    Object.assign(statusesByMode, cachedPackage.statusesByMode);
    const pendingModes = uniqueModes.filter((mode) => !layersByMode[mode]);
    let copernicusFallbackModes = [...pendingModes];
    if (pendingModes.length === 0) {
      timing.mark('cache_hit', { modes: uniqueModes.join(',') });
      timing.summary('cache_hit');
      console.log('[NDVI] CACHE_PACKAGE_HIT', {
        key: packageCacheKey,
        sceneId,
        modes: uniqueModes,
        elapsedMs: Date.now() - startedAt,
      });
      return this._finalizeGeneratePackageResponse(
        {
          scene_id: sceneId,
          packageCacheKey,
          packageStatus: 'ready',
          package_version: 'scene_band_package_v1',
          resolution_kind: resolutionKind,
          generatedAt: new Date().toISOString(),
          provider: 'render_cache',
          modes: uniqueModes,
          layersByMode,
          statusesByMode,
          elapsedMs: Date.now() - startedAt,
        },
        { packageCacheKey, timing, fromCache: true, geeInvoked: false },
      );
    }
    timing.mark('cache_miss', { pending: pendingModes.join(',') });
    console.log('[NDVI] CACHE_PACKAGE_MISS', {
      key: packageCacheKey,
      sceneId,
      readyModes: Object.keys(layersByMode),
      pendingModes,
    });
    // GEE pronto permanece principal também na prévia rápida.
    const preferCopernicusFastPreview =
      !explicitlyRequestedGee &&
      !this._geeReady({ packageMode: true, preferredProvider }) &&
      ['fast', 'fastPreview'].includes(resolutionKind) &&
      pendingModes.every((mode) =>
        ['ndvi_absolute', 'ndvi_contrast'].includes(mode));
    if (preferCopernicusFastPreview) {
      console.log('[NDVI_PACKAGE_PROVIDER_STRATEGY]', {
        strategy: 'copernicus_fast_preview_first',
        resolutionKind,
        modes: pendingModes,
      });
    }
    if (!preferCopernicusFastPreview &&
        this._geeReady({ packageMode: true, preferredProvider }) &&
        this.geeClient?.generateLayerPackage) {
      try {
        const pendingBands = bandsRequestedForModes(pendingModes);
        console.log('[NDVI_PACKAGE_BANDS]', {
          bandsRequested: pendingBands,
          bandsAvailable: 'gee_dynamic',
          bandsMissing: [],
          productLevel: 'L2A',
          tileId: sceneId || null,
        });
        timing.mark('bands_selected', { bands: pendingBands.join(','), provider: 'gee' });
        console.log('[Package] using single-pass GEE package renderer', {
          field: plotId,
          scene: sceneId,
          modes: pendingModes,
          bands: pendingBands,
        });
        const packageResult = await this.geeClient.generateLayerPackage({
          sceneId,
          polygon,
          imageDate: effectiveImageDate || normalizedImageDate || imageDate,
          startDate,
          endDate,
          maxCloud,
          farmId,
          plotId,
          modes: pendingModes,
          resolutionKind,
        });
        await Promise.all(
          pendingModes.map(async (mode) => {
          const modeStartedAt = Date.now();
          const assets = packageResult.layersByMode?.[mode];
          if (assets) assets.resolution_kind = resolutionKind;
          if (!assets) {
            statusesByMode[mode] = packageResult.statusesByMode?.[mode] || {
              status: 'unavailable',
              code: 'layer_not_returned',
              message: 'Camada não retornada pelo pacote GEE.',
              elapsedMs: 0,
            };
            return;
          }
          try {
            const stats = NdviStatsService.buildStatsForAssets(assets);
            const hasRaster = this._hasRenderableAssets(assets);
            const statsValid =
              isValidNdviStats(stats) || hasCoreRenderableNdviStats(stats);
            if (!hasRaster || !statsValid) {
              throw this._error(
                'NDVI não foi calculado com estatísticas válidas.',
                'ndvi_not_computed',
                422,
                { mode, previewGenerated: hasRaster, statsComputed: statsValid },
              );
            }
            const targetSceneId = assets.scene_id || sceneId;
            const targetDate =
              normalizeImageDate(assets.image_date) ||
              effectiveImageDate ||
              normalizedImageDate;
            const targetCloud = assets.cloud_coverage ?? cloudCoverage;
            const mapped = await this._persistGeneratedLayer({
              dbReady,
              farmId,
              plotId,
              campaignId,
              targetSceneId,
              targetDate,
              targetCloud,
              assets,
              stats,
              layerStatus: 'generated',
              polygon,
              requestedVisualMode: mode,
              meta: {
                plotId,
                farmId,
                campaignId,
                sceneId: targetSceneId,
                imageDate: targetDate,
              },
              stage: 'persist_package',
            });
            layersByMode[mode] = mapped;
            statusesByMode[mode] = {
              status: 'ready',
              layerStatus: mapped.layerStatus,
              layerResultId: mapped.layerResultId,
              elapsedMs: Date.now() - modeStartedAt,
              preview: Boolean(mapped?.preview_url || mapped?.previewUrl),
              sourceBands: sourceBandsForMode(mode),
            };
            console.log('[NDVI_PACKAGE_MODE_READY]', {
              mode,
              overlayUrl: mapped?.preview_url || mapped?.previewUrl || null,
              statsReady: true,
              elapsedMs: statusesByMode[mode].elapsedMs,
            });
            console.log(`[NDVI_LAYER] READY mode=${mode}`, statusesByMode[mode]);
            console.log(`[LayerBatch] ${mode} persisted from single GEE package`, statusesByMode[mode]);
          } catch (error) {
            statusesByMode[mode] = {
              ...normalizePackageModeError(mode, error),
              elapsedMs: Date.now() - modeStartedAt,
            };
            const statusLabel = statusesByMode[mode].status === 'unavailable'
              ? 'NDVI_PACKAGE_MODE_UNAVAILABLE'
              : 'NDVI_PACKAGE_MODE_FAILED';
            console.warn(`[${statusLabel}]`, {
              mode,
              missingBands: statusesByMode[mode].missingBands || [],
              reason: statusesByMode[mode].code,
              message: statusesByMode[mode].message,
            });
            console.warn(`[NDVI_LAYER] ${statusesByMode[mode].status === 'unavailable' ? 'UNAVAILABLE' : 'FAILED'} mode=${mode}`, statusesByMode[mode]);
            console.warn(`[LayerBatch] ${mode} persist failed from single GEE package`, statusesByMode[mode]);
          }
          }),
        );
        console.log('[Package] ready', {
          field: plotId,
          scene: packageResult.scene_id || sceneId,
          provider: 'google_earth_engine',
          readyModes: Object.keys(layersByMode),
          elapsedMs: Date.now() - startedAt,
        });
        const packageStatus = resolvePackageStatus(layersByMode, statusesByMode);
        console.log('[NDVI_PACKAGE_DONE]', {
          packageStatus,
          readyModes: Object.keys(layersByMode),
          unavailableModes: Object.entries(statusesByMode)
            .filter(([, status]) => status?.status === 'unavailable')
            .map(([mode]) => mode),
          failedModes: Object.entries(statusesByMode)
            .filter(([, status]) => status?.status === 'failed')
            .map(([mode]) => mode),
          packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
          elapsedMs: Date.now() - startedAt,
          provider: 'google_earth_engine',
        });
        // Um pacote parcialmente pronto não encerra a solicitação: os modos
        // ausentes ainda podem ser renderizados pelo Copernicus.
        if (pendingModes.every((mode) => Boolean(layersByMode[mode]))) {
          return this._finalizeGeneratePackageResponse(
            {
              scene_id: packageResult.scene_id || sceneId,
              packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
              packageStatus,
              package_version: packageResult.package_version || 'scene_band_package_v1',
              resolution_kind: packageResult.resolution_kind || 'preview',
              generatedAt: new Date().toISOString(),
              provider: 'google_earth_engine',
              modes: uniqueModes,
              layersByMode,
              statusesByMode,
              elapsedMs: Date.now() - startedAt,
            },
            {
              packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
              timing,
              fromCache: false,
              geeInvoked: true,
            },
          );
        }
        copernicusFallbackModes = pendingModes.filter((mode) => {
          if (layersByMode[mode]) return false;
          const status = statusesByMode[mode] || {};
          return status.status === 'failed' && isRecoverableProviderFailure({
            code: status.code,
            status: status.httpStatus || status.statusCode,
            message: status.message,
          });
        });
        if (copernicusFallbackModes.length === 0) {
          return this._finalizeGeneratePackageResponse(
            {
              scene_id: packageResult.scene_id || sceneId,
              packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
              packageStatus,
              package_version: packageResult.package_version || 'scene_band_package_v1',
              resolution_kind: packageResult.resolution_kind || resolutionKind,
              generatedAt: new Date().toISOString(),
              provider: 'google_earth_engine',
              modes: uniqueModes,
              layersByMode,
              statusesByMode,
              elapsedMs: Date.now() - startedAt,
            },
            {
              packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
              timing,
              fromCache: false,
              geeInvoked: true,
            },
          );
        }
        console.warn('[Package] GEE falhou de forma recuperável; usando contingência', {
          field: plotId,
          scene: sceneId,
          fallbackModes: copernicusFallbackModes,
          statusesByMode,
        });
      } catch (error) {
        if (!isRecoverableProviderFailure(error)) throw error;
        console.warn('[Package] single-pass GEE package failed; falling back to per-mode orchestration', {
          code: error?.code,
          message: error?.message || String(error),
        });
      }
    }

    if (this.processClient?.generateLayerPackage && copernicusFallbackModes.length > 0) {
      try {
        console.log('[Package] using Copernicus internal-grid package renderer', {
          field: plotId,
          scene: sceneId,
          modes: pendingModes,
        });
        const copernicusModes = copernicusFallbackModes.filter(
          (mode) => !layersByMode[mode],
        );
        const packageResult = await this.processClient.generateLayerPackage({
          sceneId,
          polygon,
          imageDate: effectiveImageDate || normalizedImageDate || imageDate,
          farmId,
          plotId,
          modes: copernicusModes,
          force: false,
        });
        await Promise.all(
          copernicusModes.map(async (mode) => {
          const modeStartedAt = Date.now();
          const assets = packageResult.layersByMode?.[mode];
          if (assets) assets.resolution_kind = resolutionKind;
          if (!assets) {
            statusesByMode[mode] = packageResult.statusesByMode?.[mode] || {
              status: 'unavailable',
              code: 'layer_not_returned',
              message: 'Camada não retornada pelo pacote Copernicus.',
              elapsedMs: 0,
            };
            return;
          }
          try {
            const stats = NdviStatsService.buildStatsForAssets(assets);
            const hasRaster = this._hasRenderableAssets(assets);
            const statsValid =
              isValidNdviStats(stats) || hasCoreRenderableNdviStats(stats);
            if (!hasRaster || !statsValid) {
              throw this._error(
                'Camada do pacote Copernicus sem raster ou estatísticas válidas.',
                'package_layer_not_computed',
                422,
                { mode, previewGenerated: hasRaster, statsComputed: statsValid },
              );
            }
            const targetSceneId = assets.scene_id || sceneId;
            const targetDate =
              normalizeImageDate(assets.image_date) ||
              effectiveImageDate ||
              normalizedImageDate;
            const targetCloud = assets.cloud_coverage ?? cloudCoverage;
            const mapped = await this._persistGeneratedLayer({
              dbReady,
              farmId,
              plotId,
              campaignId,
              targetSceneId,
              targetDate,
              targetCloud,
              assets,
              stats,
              layerStatus: 'generated',
              polygon,
              requestedVisualMode: mode,
              meta: {
                plotId,
                farmId,
                campaignId,
                sceneId: targetSceneId,
                imageDate: targetDate,
              },
              stage: 'persist_copernicus_package',
            });
            layersByMode[mode] = mapped;
            statusesByMode[mode] = {
              status: 'ready',
              layerStatus: mapped.layerStatus,
              layerResultId: mapped.layerResultId,
              elapsedMs: Date.now() - modeStartedAt,
              preview: Boolean(mapped?.preview_url || mapped?.previewUrl),
              source: 'copernicus_internal_grid_package',
              sourceBands: sourceBandsForMode(mode),
            };
            console.log(`[NDVI_LAYER] READY mode=${mode}`, statusesByMode[mode]);
          } catch (error) {
            statusesByMode[mode] = {
              ...normalizePackageModeError(mode, error),
              elapsedMs: Date.now() - modeStartedAt,
            };
            console.warn(`[NDVI_LAYER] ${statusesByMode[mode].status === 'unavailable' ? 'UNAVAILABLE' : 'FAILED'} mode=${mode}`, statusesByMode[mode]);
          }
          }),
        );
        const packageStatus = resolvePackageStatus(layersByMode, statusesByMode);
        // O pacote já tentou cada modo ausente e devolveu um estado explícito.
        // Repetir imediatamente as mesmas chamadas por modo pode dobrar o
        // tempo de espera (e continuar a processar após o timeout do app).
        const attemptedEveryMode = copernicusModes.every(
          (mode) => Boolean(statusesByMode[mode]),
        );
        if (attemptedEveryMode || Object.keys(layersByMode).length > 0) {
          return this._finalizeGeneratePackageResponse(
            {
              scene_id: packageResult.scene_id || sceneId,
              packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
              packageStatus,
              package_version: packageResult.package_version || 'scene_band_package_v1',
              resolution_kind: packageResult.resolution_kind || 'preview',
              generatedAt: packageResult.generatedAt || new Date().toISOString(),
              provider: packageResult.provider || 'copernicus_dataspace',
              modes: uniqueModes,
              layersByMode,
              statusesByMode,
              elapsedMs: Date.now() - startedAt,
            },
            {
              packageCacheKey: packageResult.packageCacheKey || packageCacheKey,
              timing,
              fromCache: false,
              geeInvoked: false,
            },
          );
        }
        console.warn('[Package] Copernicus package renderer returned no ready layers; falling back', {
          field: plotId,
          scene: sceneId,
          statusesByMode,
        });
      } catch (error) {
        console.warn('[Package] Copernicus package renderer failed; falling back to per-mode orchestration', {
          code: error?.code,
          message: error?.message || String(error),
        });
      }
    }

    const runModeFallback = async (mode) => {
      const modeStartedAt = Date.now();
      try {
        console.log(`[LayerBatch] generating ${mode} from package request`);
        const layer = await this.generateLayer({
          farmId,
          plotId,
          campaignId,
          sceneId,
          polygon,
          imageDate: effectiveImageDate || normalizedImageDate || imageDate,
          cloudCoverage,
          startDate,
          endDate,
          maxCloud,
          colormapMode,
          visualMode: mode,
          persistGenerated,
          force,
        });
        layersByMode[mode] = layer;
        statusesByMode[mode] = {
          status: 'ready',
          elapsedMs: Date.now() - modeStartedAt,
          preview: Boolean(layer?.preview_url || layer?.previewUrl),
          sourceBands: sourceBandsForMode(mode),
        };
        console.log(`[NDVI_LAYER] READY mode=${mode}`, statusesByMode[mode]);
        console.log(`[LayerBatch] ${mode} ready preview`, statusesByMode[mode]);
      } catch (error) {
        statusesByMode[mode] = {
          ...normalizePackageModeError(mode, error),
          elapsedMs: Date.now() - modeStartedAt,
        };
        console.warn(`[NDVI_LAYER] ${statusesByMode[mode].status === 'unavailable' ? 'UNAVAILABLE' : 'FAILED'} mode=${mode}`, statusesByMode[mode]);
        console.warn('[NDVI_PACKAGE_MODE_SKIP]', {
          mode,
          code: statusesByMode[mode].code,
          message: statusesByMode[mode].message,
        });
        console.warn(`[LayerBatch] ${mode} unavailable/failed`, statusesByMode[mode]);
      }
    };
    // Fallback per-mode com concorrência limitada (evita 5 Process/GEE em série
    // e também evita saturar o provedor com 5 em paralelo).
    const fallbackConcurrency = 2;
    const fallbackModes = pendingModes.filter((mode) => !layersByMode[mode]);
    for (let i = 0; i < fallbackModes.length; i += fallbackConcurrency) {
      const chunk = fallbackModes.slice(i, i + fallbackConcurrency);
      await Promise.all(chunk.map((mode) => runModeFallback(mode)));
    }

    const packageStatus = resolvePackageStatus(layersByMode, statusesByMode);
    console.log('[NDVI_PACKAGE_DONE]', {
      packageStatus,
      readyModes: Object.keys(layersByMode),
      unavailableModes: Object.entries(statusesByMode)
        .filter(([, status]) => status?.status === 'unavailable')
        .map(([mode]) => mode),
      failedModes: Object.entries(statusesByMode)
        .filter(([, status]) => status?.status === 'failed')
        .map(([mode]) => mode),
      packageCacheKey,
      elapsedMs: Date.now() - startedAt,
      provider: 'mixed_or_copernicus',
    });
    console.log('[NDVI_PACKAGE_GENERATE_DONE]', {
      farmId,
      plotId,
      sceneId,
      readyModes: Object.keys(layersByMode),
      elapsedMs: Date.now() - startedAt,
    });
    console.log('[Package] ready', {
      field: plotId,
      scene: sceneId,
      readyModes: Object.keys(layersByMode),
      elapsedMs: Date.now() - startedAt,
    });

    return this._finalizeGeneratePackageResponse(
      {
        scene_id: sceneId,
        packageCacheKey,
        packageStatus,
        package_version: 'scene_band_package_v1',
        resolution_kind: resolutionKind,
        generatedAt: new Date().toISOString(),
        modes: uniqueModes,
        layersByMode,
        statusesByMode,
        elapsedMs: Date.now() - startedAt,
      },
      { packageCacheKey, timing, fromCache: false, geeInvoked: false },
    );
  }

  async generateLayer({
    persistGenerated = true,
    farmId,
    plotId,
    campaignId = null,
    sceneId,
    polygon,
    imageDate,
    cloudCoverage = null,
    startDate = null,
    endDate = null,
    maxCloud = null,
    colormapMode = 'ndvi_contrast',
    visualMode = null,
    force = false,
    preferredProvider = null,
  }) {
    this._assertExplicitGeeReady(preferredProvider);
    const requestedVisualMode = resolveRequestedVisualMode(
      visualMode || colormapMode || 'ndvi_contrast',
    );
    const meta = {
      plotId,
      farmId,
      campaignId,
      sceneId: sceneId || null,
      imageDate: resolveSceneAcquisitionDate({ sceneId, imageDate }),
    };
    let stage = 'init';
    const requestBands = sourceBandsForMode(requestedVisualMode);
    const timing = createNdviTimingTrace({
      requestId: newNdviRequestId('gen'),
      plotId,
      sceneId: sceneId || '-',
      farmId,
      mode: requestedVisualMode,
      source: 'generateLayer',
    });

    try {
      timing.mark('request_started', {
        bands: requestBands.join(','),
        force: Boolean(force),
      });
      logGenerateStart(meta);
      stage = 'provider_check';
      const providerStatus = getNdviProviderStatus();
      logGenerateStage(
        meta,
        stage,
        `providerRequested=${providerStatus.ndvi_provider} ` +
          `providerUsed=${providerStatus.cloud_api_uses} activeProvider=${providerStatus.active_provider} ` +
          `collection=sentinel-2-l2a bands=${requestBands.join(',')}`,
      );
      const geeAvailable = this._geeReady({ preferredProvider });
      const cdseCover = isCdseSurfaceCoverMode(requestedVisualMode);

      stage = 'validate';
    this._requireScope({ farmId, plotId });
    if (!polygon || polygon.type !== 'Polygon') {
      throw this._error('Talhão sem polígono válido', 'plot_polygon_missing', 400);
    }
      if (!Array.isArray(polygon.coordinates?.[0]) || polygon.coordinates[0].length < 4) {
        throw this._error(
          'Polígono inválido (anel insuficiente)',
          'invalid_polygon',
          400,
        );
      }

      const bboxStr = this.catalogClient.polygonToBbox(polygon)?.join(',') ?? '-';
      logGenerateStage(meta, stage, `bbox=${bboxStr} polygonRing=${polygon.coordinates[0].length}`);

      if (!geeAvailable) {
        assertCopernicusReady(this.authClient);
      }

      stage = 'ensure_schema';
      const dbReady = persistGenerated && await this._tryEnsureSchema('generateLayer');
      logGenerateStage(meta, stage, `dbReady=${dbReady}`);

      let targetSceneId = sceneId ? String(sceneId).trim() : null;
      let targetDate = meta.imageDate;
    let targetCloud = cloudCoverage;
      const requestImageDate = normalizeImageDate(imageDate);
      if (targetDate && requestImageDate && targetDate !== requestImageDate) {
        console.warn('[NDVI_GENERATE_DATE_MISMATCH]', {
          sceneId: targetSceneId,
          requestImageDate,
          effectiveImageDate: targetDate,
          visualMode: requestedVisualMode,
        });
      }

    if (!targetSceneId) {
        stage = 'search_fallback';
        logGenerateStage(meta, stage);
      const scenes = await (geeAvailable
        ? this.geeClient.searchScenes.bind(this.geeClient)
        : this.catalogClient.searchSentinelScenes.bind(this.catalogClient))({
        polygon,
        startDate: startDate || imageDate,
        endDate: endDate || imageDate,
        maxCloud: maxCloud ?? 20,
      });
      if (!scenes.length) {
        throw this._error(
          'Nenhuma imagem adequada foi encontrada para o período selecionado',
          'empty_scenes',
          404,
        );
      }
      const best = scenes[0];
        targetSceneId = String(best.scene_id || best.id);
        targetDate = normalizeImageDate(best.image_date) || targetDate;
        targetCloud = best.cloud_coverage ?? targetCloud;
        meta.sceneId = targetSceneId;
        meta.imageDate = targetDate;
      }

      if (!targetDate) {
        throw this._error('image_date é obrigatório', 'invalid_image_date', 400);
      }

      stage = 'visual_mode_gate';
      let persistedRaster = null;
      if (requestedVisualMode !== 'ndvi_contrast' && !geeAvailable) {
        try {
          persistedRaster = await loadInternalGrid({
            plotId,
            sceneId: targetSceneId,
            schemaVersion: RASTER_SCHEMA_NUM,
            polygonHash: hashPolygonForPackage(polygon),
          });
        } catch (_) {
          persistedRaster = null;
        }
        // Unknown modes must fail early. Known Sentinel/Copernicus modes can be
        // generated remotely even when no internal raster exists yet.
        if (!persistedRaster) {
          assertVisualModeSupported({
            visualMode: requestedVisualMode,
            raster: { bands: { ndvi: [1], ndre: [1], savi: [1], bsi: [1], ndmi: [1] } },
            geeAvailable,
          });
          logGenerateStage(meta, stage, 'remote_copernicus_generation=allowed');
        } else {
          assertVisualModeSupported({
            visualMode: requestedVisualMode,
            raster: persistedRaster,
            geeAvailable,
          });
        }
      }

      stage = 'cache_lookup';
      logGenerateStage(
        meta,
        stage,
        `sceneId=${targetSceneId} dbReady=${dbReady} force=${force}`,
      );
      let cached = null;
      if (!force && dbReady) {
        try {
          cached = await this.repository.findRecentCache({
      farmId,
      plotId,
      imageDate: targetDate,
            sceneId: targetSceneId,
      maxCloud,
            visualMode: requestedVisualMode,
          });
        } catch (cacheError) {
          console.warn(
            `⚠️ [NDVI] cache lookup ignorado plotId=${plotId}: ${cacheError.message}`,
          );
        }
      } else if (force) {
        console.log('[NDVI_FORCE_CACHE_CHECK]', {
          force,
          cacheHit: false,
          cachedVisualMode: null,
          cachedHasContrast: false,
          requestedVisualMode,
        });
      }

    if (cached) {
        if (!isValidNdviLayerRow(cached)) {
          console.warn(
            `⚠️ [NDVI] cache ignorado plotId=${plotId} sceneId=${targetSceneId} ` +
              `imageDate=${targetDate} — stats inválidas ou NDVI zerado`,
          );
          if (dbReady && cached.id) {
            try {
              await this.repository.markLayerFailed(cached.id);
            } catch (markErr) {
              console.warn(
                `⚠️ [NDVI] markLayerFailed ignorado id=${cached.id}: ${markErr.message}`,
              );
            }
          }
          cached = null;
        }
      }

      if (cached) {
        let mapped = NdviResponseMapper.mapLayer(cached);
        const contrastOk = layerMeetsContrastContract(mapped, requestedVisualMode, {
          requestBounds: this._boundsFromPolygon(polygon),
        });
        console.log('[NDVI_FORCE_CACHE_CHECK]', {
          force,
          cacheHit: true,
          cachedVisualMode: mapped?.visual_mode ?? null,
          cachedHasContrast: contrastOk,
          requestedVisualMode,
        });
        if (contrastOk && this._cacheMatchesRequest(cached, {
          polygon, sceneId: targetSceneId, mode: requestedVisualMode,
          resolutionKind: 'final',
        })) {
          mapped = this._mergeMappedLayerFromAssets(mapped, null, {
            polygon,
            requestedVisualMode,
          });
          this._assertReadyLayerOrThrow(mapped, meta);
          this._assertContrastContractOrThrow(mapped, meta, {
            requestedVisualMode,
            polygon,
          });
          timing.mark('cache_hit');
          timing.summary('cache_hit');
          logGenerateOk(meta, mapped, { cacheHit: true });
          return mapped;
        }
        console.log(
          '[NDVI_DEBUG_CACHE] Cache rejected: mode mismatch or missing contrast/bounds.',
        );
        cached = null;
      }

      stage = 'raster_reuse';
      try {
        // Copernicus-first: GEE fica dormente por padrão. Quando não há opt-in
        // explícito, reutilizamos raster Copernicus persistido para modos
        // avançados sem chamar Earth Engine.
        const reused = geeAvailable
          ? null
          : await this.processClient.tryGenerateFromPersistedRaster?.({
      sceneId: targetSceneId,
      polygon,
      imageDate: targetDate,
      farmId,
      plotId,
          visualMode: requestedVisualMode,
          colormapMode,
        });
        if (reused?.preview_url && reused?.raster_available) {
            logGenerateStage(meta, stage, 'hit=persisted_raster');
            const stats = NdviStatsService.buildStatsForAssets(reused);
            const plotBounds = this._boundsFromPolygon(polygon);
            const layerId = randomUUID();
            let saved = null;
            if (dbReady) {
              saved = await this.repository.upsertLayer({
      id: layerId,
                scene_id: String(targetSceneId),
      farm_id: farmId,
      plot_id: plotId,
      campaign_id: campaignId,
                source: reused.source || 'sentinel-2-l2a',
      image_date: targetDate,
      cloud_coverage: targetCloud,
      resolution_m: 10,
      ...stats,
                agronomic_stats: {
                  ...stats,
                  schema_version: 'ndvi_v3',
                  ndvi_schema_version: 3,
                  contrast: reused.contrast ?? stats.contrast,
                  visual_mode: reused.visual_mode ?? requestedVisualMode,
                  bounds: plotBounds,
                  renderer_version:
                    reused.rendererVersion ?? reused.renderer_version ?? reused.contrast?.rendererVersion ?? null,
                  raster_available: true,
                  raster_storage_key: reused.raster_storage_key,
                  raster_storage_provider: reused.raster_storage_provider,
                  raster_schema_version: reused.raster_schema_version,
                  zones: reused.zones ?? stats.zones ?? [],
                  spatial_metrics: reused.spatial_metrics ?? stats.spatial_metrics,
                  rendering: reused.rendering ?? stats.rendering,
                  diagnosis: reused.diagnosis ?? stats.diagnosis ?? null,
                  legend: reused.legend ?? stats.legend ?? null,
                  sourceContext: reused.sourceContext ?? stats.sourceContext ?? null,
                  source_context: reused.source_context ?? stats.source_context ?? null,
                  cacheHit: true,
                  cacheTag: reused.cacheTag ?? reused.cache_tag ?? null,
                  generatedAt: reused.generatedAt ?? reused.generated_at ?? null,
                },
                schema_version: 'ndvi_v3',
                ndvi_schema_version: 3,
                visual_mode: reused.visual_mode ?? requestedVisualMode,
                preview_url: reused.preview_url,
                raster_available: true,
                status: 'generated',
              });
            }
            const mapped = NdviResponseMapper.mapLayer(
              saved || this._buildEphemeralLayerRow({
                layerId,
                farmId,
                plotId,
                campaignId,
                targetSceneId,
                targetDate,
                targetCloud,
                layerStatus: 'generated',
                stats,
                assets: reused,
                bounds: plotBounds,
                requestedVisualMode,
              }),
            );
            this._assertReadyLayerOrThrow(mapped, meta);
            this._assertContrastContractOrThrow(mapped, meta, {
              requestedVisualMode,
              polygon,
            });
            logGenerateOk(meta, mapped, { cacheHit: false, rasterReuse: true });
            return mapped;
          }
      } catch (reuseErr) {
        console.warn(`⚠️ [NDVI] raster reuse ignorado: ${reuseErr.message}`);
      }

      stage = 'process';
      logGenerateStage(meta, stage, `provider=${geeAvailable && !cdseCover ? 'gee' : 'copernicus'}`);
      const processParams = {
        sceneId: targetSceneId,
        polygon,
        imageDate: targetDate,
        startDate,
        endDate,
        maxCloud,
        farmId,
        plotId,
        campaignId,
        colormapMode,
        visualMode: requestedVisualMode,
        forceRemote: force,
      };

      let assets;
      let assetProvider = 'copernicus_dataspace';
      if (geeAvailable && !cdseCover) {
        try {
          assets = await this.geeClient.generateLayer(processParams);
          // O manager/cliente devolve { provider, layer } ou layer direto.
          if (assets?.layer) {
            assetProvider = assets.provider || 'google_earth_engine';
            assets = assets.layer;
          } else {
            assetProvider = assets?.provider_used || assets?.provider || 'google_earth_engine';
          }
        } catch (geeError) {
          // CDSE cobre NDVI absoluto/contraste e cobertura categórica.
          // Só modos avançados sem fallback CDSE propagam 422.
          const cdseFallbackModes = new Set([
            'ndvi_contrast',
            'ndvi_absolute',
            'post_harvest_cover',
            'bsi_soil',
          ]);
          if (!isRecoverableProviderFailure(geeError) ||
              !cdseFallbackModes.has(String(requestedVisualMode))) {
            throw this._error(
              geeError?.message ||
                `Modo "${requestedVisualMode}" exige Google Earth Engine.`,
              geeError?.code || 'unsupported_visual_mode',
              geeError?.status || 422,
              { requestedVisualMode, provider: 'google_earth_engine' },
            );
          }
          console.warn(
            `⚠️ [NDVI] GEE falhou (${requestedVisualMode}), fallback Copernicus: ${geeError?.message || geeError}`,
          );
          assets = null;
        }
      }

      if (!assets) {
        try {
          assets = await this.processClient.generateNdviLayer(processParams);
          assetProvider = 'copernicus_dataspace';
        } catch (processError) {
          const alternative = await this._tryGenerateAlternativeSceneLayer({
            farmId,
            plotId,
            polygon,
            failedSceneId: targetSceneId,
            targetDate,
            startDate,
            endDate,
            maxCloud,
            requestedVisualMode,
            colormapMode,
            originalError: processError,
          });
          if (alternative) {
            assets = alternative.assets;
            targetSceneId = alternative.sceneId;
            targetDate = alternative.imageDate;
            targetCloud = alternative.cloudCoverage ?? targetCloud;
            meta.sceneId = targetSceneId;
            meta.imageDate = targetDate;
            assetProvider = 'copernicus_dataspace_alternative_scene';
            logGenerateStage(
              meta,
              'process_fallback',
              `alternativeSceneId=${targetSceneId} alternativeDate=${targetDate}`,
            );
          } else {
            throw this._providerError(
              processError,
              'Não foi possível gerar NDVI no provedor de imagens',
            );
          }
        }
      }
      logGenerateStage(meta, 'provider_used', assetProvider);

      const hasRaster = this._hasRenderableAssets(assets);
      const stats = NdviStatsService.buildStatsForAssets(assets);
      const rawStatsProbe = {
        ndvi_mean: assets?.ndvi_mean ?? assets?.ndviMean,
        ndvi_min: assets?.ndvi_min ?? assets?.ndviMin,
        ndvi_max: assets?.ndvi_max ?? assets?.ndviMax,
        very_low_percent: assets?.very_low_percent ?? assets?.veryLowPercent,
        low_percent: assets?.low_percent ?? assets?.lowPercent,
        medium_percent: assets?.medium_percent ?? assets?.mediumPercent,
        high_percent: assets?.high_percent ?? assets?.highPercent,
      };
      const statsValid = isValidNdviStats(stats) || hasCoreRenderableNdviStats(stats);
      const layerStatus =
        hasRaster && statsValid ? 'generated' : 'metadata_only';

      if (!hasRaster || !statsValid) {
        const alternative = await this._tryGenerateAlternativeSceneLayer({
          farmId,
          plotId,
          polygon,
          failedSceneId: targetSceneId,
          targetDate,
          startDate,
          endDate,
          maxCloud,
          requestedVisualMode,
          colormapMode,
          originalError: new Error('Camada sem preview ou estatísticas válidas.'),
        });
        if (alternative) {
          assets = alternative.assets;
          targetSceneId = alternative.sceneId;
          targetDate = alternative.imageDate;
          targetCloud = alternative.cloudCoverage ?? targetCloud;
          meta.sceneId = targetSceneId;
          meta.imageDate = targetDate;
          assetProvider = 'copernicus_dataspace_alternative_scene';
          logGenerateStage(
            meta,
            'stats_fallback',
            `alternativeSceneId=${targetSceneId} alternativeDate=${targetDate}`,
          );
          const fallbackStats = NdviStatsService.buildStatsForAssets(assets);
          const fallbackHasRaster = this._hasRenderableAssets(assets);
          const fallbackStatsValid =
            isValidNdviStats(fallbackStats) ||
            hasCoreRenderableNdviStats(fallbackStats);
          if (fallbackHasRaster && fallbackStatsValid) {
            stage = 'persist';
            logGenerateStage(meta, stage, 'status=generated dbReady=' + dbReady);
            const mapped = await this._persistGeneratedLayer({
              dbReady,
              farmId,
              plotId,
              campaignId,
              targetSceneId,
              targetDate,
              targetCloud,
              assets,
              stats: fallbackStats,
              layerStatus: 'generated',
              polygon,
              requestedVisualMode,
              meta,
              stage,
            });
            logGenerateOk(meta, mapped, {
              rasterGenerated: 'yes',
              statsComputed: 'yes',
              colormapMode: assets?.colormap_mode ?? '-',
              fallbackScene: 'yes',
            });
            return mapped;
          }
        }
        const reason =
          invalidNdviStatsReason(rawStatsProbe) ||
          invalidNdviStatsReason(stats) ||
          (!hasRaster ? 'no_preview' : 'invalid_stats');
        console.warn(
          `⚠️ [NDVI][generate] ndvi_not_computed plotId=${plotId} sceneId=${targetSceneId} ` +
            `reason=${reason} preview=${hasRaster ? 'yes' : 'no'} ` +
            `mean=${stats?.ndvi_mean ?? '-'} min=${stats?.ndvi_min ?? '-'} max=${stats?.ndvi_max ?? '-'} ` +
            `veryLow=${stats?.very_low_percent ?? '-'} low=${stats?.low_percent ?? '-'} ` +
            `medium=${stats?.medium_percent ?? '-'} high=${stats?.high_percent ?? '-'}`,
        );
        throw this._error(
          'NDVI não foi calculado com estatísticas válidas.',
          'ndvi_not_computed',
          422,
          {
            previewGenerated: hasRaster,
            statsComputed: false,
            reason,
          },
        );
      }

      stage = 'persist';
      logGenerateStage(meta, stage, `status=${layerStatus} dbReady=${dbReady}`);
      const mapped = await this._persistGeneratedLayer({
        dbReady,
        farmId,
        plotId,
        campaignId,
        targetSceneId,
        targetDate,
        targetCloud,
        assets,
        stats,
        layerStatus,
        polygon,
        requestedVisualMode,
        meta,
        stage,
      });
      logGenerateOk(meta, mapped, {
        rasterGenerated: hasRaster ? 'yes' : 'no',
        statsComputed: stats?.ndvi_mean != null ? 'yes' : 'no',
        colormapMode: assets?.colormap_mode ?? '-',
      });
      return mapped;
    } catch (error) {
      logGenerateFail(meta, stage, error);
      if (error?.code && error?.status) throw error;
      throw this._error(
        'Falha ao gerar camada NDVI',
        'generate_failed',
        500,
        { stage, cause: error?.message },
      );
    }
  }

  async _tryGenerateAlternativeSceneLayer({
    farmId,
    plotId,
    polygon,
    failedSceneId,
    targetDate,
    startDate,
    endDate,
    maxCloud,
    requestedVisualMode,
    colormapMode,
    originalError,
  }) {
    if (!this.catalogClient?.searchSentinelScenes || !this.processClient?.generateNdviLayer) {
      return null;
    }
    if (!polygon || polygon.type !== 'Polygon') return null;

    const centerDate = normalizeImageDate(targetDate);
    const fromText = normalizeImageDate(startDate) || centerDate;
    const toText = normalizeImageDate(endDate) || centerDate;
    const from = fromText ? new Date(`${fromText}T00:00:00Z`) : null;
    const to = toText ? new Date(`${toText}T00:00:00Z`) : null;
    const fallbackStart = from
      ? new Date(from.getTime() - 3 * 24 * 60 * 60 * 1000)
      : null;
    const fallbackEnd = to
      ? new Date(to.getTime() + 3 * 24 * 60 * 60 * 1000)
      : null;
    const start = fallbackStart?.toISOString().slice(0, 10) || centerDate;
    const end = fallbackEnd?.toISOString().slice(0, 10) || centerDate;
    if (!start || !end) return null;

    console.warn('[NDVI_PROVIDER_FALLBACK_SCENE_SEARCH]', {
      plotId,
      failedSceneId,
      targetDate,
      requestedVisualMode,
      originalError: originalError?.message || String(originalError || ''),
      start,
      end,
    });

    let scenes = [];
    try {
      scenes = await this.catalogClient.searchSentinelScenes({
        polygon,
        startDate: start,
        endDate: end,
        maxCloud: maxCloud ?? 20,
      });
    } catch (searchError) {
      console.warn('[NDVI_PROVIDER_FALLBACK_SCENE_SEARCH_FAILED]', {
        plotId,
        failedSceneId,
        message: searchError?.message || String(searchError),
      });
      return null;
    }

    const failedKey = String(failedSceneId || '').trim();
    const candidates = scenes
      .map((scene) => ({
        sceneId: String(scene.scene_id || scene.id || '').trim(),
        imageDate: normalizeImageDate(scene.image_date || scene.date || scene.datetime),
        cloudCoverage: scene.cloud_coverage ?? scene.cloudCoverage ?? null,
      }))
      .filter((scene) => scene.sceneId && scene.sceneId !== failedKey && scene.imageDate)
      .sort((a, b) => Number(a.cloudCoverage ?? 100) - Number(b.cloudCoverage ?? 100))
      .slice(0, 3);

    for (const candidate of candidates) {
      try {
        console.warn('[NDVI_PROVIDER_FALLBACK_SCENE_TRY]', {
          plotId,
          failedSceneId,
          candidateSceneId: candidate.sceneId,
          candidateDate: candidate.imageDate,
          candidateCloud: candidate.cloudCoverage,
        });
        const assets = await this.processClient.generateNdviLayer({
          sceneId: candidate.sceneId,
          polygon,
          imageDate: candidate.imageDate,
          farmId,
          plotId,
          colormapMode,
          visualMode: requestedVisualMode,
          forceRemote: true,
        });
        const stats = NdviStatsService.buildStatsForAssets(assets);
        const ok =
          this._hasRenderableAssets(assets) &&
          (isValidNdviStats(stats) || hasCoreRenderableNdviStats(stats));
        if (!ok) {
          console.warn('[NDVI_PROVIDER_FALLBACK_SCENE_REJECTED]', {
            plotId,
            candidateSceneId: candidate.sceneId,
            preview: this._hasRenderableAssets(assets),
            ndviMean: stats?.ndvi_mean ?? null,
          });
          continue;
        }
        return {
          assets,
          sceneId: candidate.sceneId,
          imageDate: candidate.imageDate,
          cloudCoverage: candidate.cloudCoverage,
        };
      } catch (candidateError) {
        console.warn('[NDVI_PROVIDER_FALLBACK_SCENE_FAILED]', {
          plotId,
          candidateSceneId: candidate.sceneId,
          message: candidateError?.message || String(candidateError),
        });
      }
    }

    return null;
  }

  async attachLayer({ campaignId, farmId, plotId, layerId, payload = {} }) {
    if (!campaignId) {
      throw this._error('campaign_id é obrigatório', 'campaign_required', 400);
    }
    this._requireScope({ farmId, plotId });
    const dbReady = await this._tryEnsureSchema('attachLayer');
    if (!dbReady) {
      throw this._error(
        'Serviço NDVI indisponível. Tente novamente em instantes.',
        'NDVI_SERVICE_UNAVAILABLE',
        503,
        { stage: 'attach', cause: 'database_unavailable' },
      );
    }

    const layerPayload = payload.layer || payload;
    const resolvedLayerId =
      layerId || layerPayload.layer_id || layerPayload.id || payload.layer_id;

    try {
    let layer = null;
    if (resolvedLayerId) {
      layer = await this.repository.getById(resolvedLayerId);
    }

    if (!layer) throw this._error('Camada final não encontrada', 'layer_not_found', 404);
    const ag = layer.agronomic_stats ?? {};
    if (ag.layer_status !== 'FINAL_READY' ||
        Number(ag.validPixelCoveragePct) < 70 ||
        !ag.provenance?.polygonHash || !ag.provenance?.bounds) {
      throw this._error('Somente camada final validada pode ser vinculada à coleta.',
        'layer_not_final_ready', 422);
    }
    if (String(layer.farm_id) !== String(farmId) || String(layer.plot_id) !== String(plotId)) {
      throw this._error('Camada pertence a outro talhão.', 'layer_scope_mismatch', 403);
    }

    const requestedReference = payload.collection_reference || payload.collectionReference || {};
    const provenanceBounds = ag.provenance?.bounds;
    const bbox = [
      provenanceBounds?.west,
      provenanceBounds?.south,
      provenanceBounds?.east,
      provenanceBounds?.north,
    ].map(Number);
    if (bbox.some((value) => !Number.isFinite(value)) ||
        bbox[0] < -180 || bbox[2] > 180 || bbox[1] < -90 || bbox[3] > 90 ||
        bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) {
      throw this._error(
        'Referência geoespacial sem bbox válido.',
        'collection_reference_invalid',
        422,
      );
    }
    if (Array.isArray(requestedReference.bbox)) {
      const requestedBbox = requestedReference.bbox.map(Number);
      const matchesCanonical = requestedBbox.length === 4 &&
        requestedBbox.every((value, index) =>
          Number.isFinite(value) && Math.abs(value - bbox[index]) <= 1e-7);
      if (!matchesCanonical) {
        throw this._error(
          'bbox informado diverge da camada processada.',
          'collection_reference_mismatch',
          422,
        );
      }
    }
    const canonicalCrs = ag.provenance?.crs;
    if (!canonicalCrs) {
      throw this._error(
        'Camada processada sem CRS canônico.',
        'collection_reference_invalid',
        422,
      );
    }
    const requestedCrs = requestedReference.crs == null
      ? null
      : String(requestedReference.crs).trim();
    if (requestedCrs && requestedCrs.toUpperCase() !== String(canonicalCrs).toUpperCase()) {
      throw this._error(
        'CRS informado diverge da camada processada.',
        'collection_reference_mismatch',
        422,
      );
    }
    const requestedVisualScale = requestedReference.visualScale ||
      requestedReference.visual_scale || {};
    const inspectionContrastPercent = Number(
      requestedVisualScale.inspectionContrastPercent ?? 100,
    );
    if (!Number.isFinite(inspectionContrastPercent) ||
        inspectionContrastPercent < 0 || inspectionContrastPercent > 100) {
      throw this._error(
        'Escala visual informada é inválida.',
        'collection_reference_invalid',
        422,
      );
    }
    const visualScale = {
      inspectionContrastPercent,
      absoluteMin: -0.2,
      absoluteMax: 1,
      adaptiveP2: ag.ndvi_p2 ?? ag.contrast?.p2 ?? ag.ndvi_p5 ?? ag.contrast?.p5 ?? null,
      adaptiveP98: ag.ndvi_p98 ?? ag.contrast?.p98 ?? ag.ndvi_p95 ?? ag.contrast?.p95 ?? null,
    };
    const collectionReference = {
      schema: 'fortsmart.soil-collection.ndvi-reference',
      version: 1,
      artifactId: ag.layerResultId || ag.layer_result_id || layer.id,
      fieldId: String(plotId),
      campaignId: String(campaignId),
      sceneId: layer.scene_id || layer.id,
      index: layer.visual_mode || 'ndvi_absolute',
      timestamp: new Date(layer.image_date).toISOString(),
      attachedAt: new Date().toISOString(),
      crs: canonicalCrs,
      bbox,
      visualScale,
      validCoveragePercent: Number(ag.validPixelCoveragePct),
      resolutionM: layer.resolution_m == null ? null : Number(layer.resolution_m),
      provider: layer.provider || ag.provenance?.provider || null,
      source: layer.source || null,
      provenance: ag.provenance || null,
    };

    const activated = await this.repository.setActiveLayer({
      campaignId,
      layerId: layer.id,
      farmId,
      plotId,
      collectionReference,
    });

    if (!activated) {
      throw this._error('Não foi possível ativar camada NDVI', 'activate_failed', 500);
    }

    return NdviResponseMapper.mapLayer(activated);
    } catch (error) {
      if (error?.code && error?.status) throw error;
      const pgCode = error?.code;
      if (pgCode === '28P01' || pgCode === 'ECONNREFUSED' || pgCode === 'ENOTFOUND') {
        throw this._error(
          'Serviço NDVI indisponível. Tente novamente em instantes.',
          'NDVI_SERVICE_UNAVAILABLE',
          503,
          { stage: 'attach', pg_code: pgCode },
        );
      }
      throw error;
    }
  }

  async getActiveLayer({ campaignId, farmId, plotId }) {
    if (!campaignId) {
      throw this._error('campaign_id é obrigatório', 'campaign_required', 400);
    }
    this._requireScope({ farmId, plotId });
    await this.repository.ensureSchema();
    const layer = await this.repository.getActiveByCampaign({ campaignId, farmId, plotId });
    return layer ? NdviResponseMapper.mapLayer(layer) : null;
  }

  async refreshCampaign({
    campaignId,
    farmId,
    plotId,
    polygon,
    startDate,
    endDate,
    maxCloud,
  }) {
    const active = await this.getActiveLayer({ campaignId, farmId, plotId });
    const scenes = await this.searchScenes({
      farmId,
      plotId,
      campaignId,
      polygon,
      startDate,
      endDate,
      maxCloud,
    });

    return {
      active_layer_id: active?.layer_id || active?.id || null,
      scenes,
    };
  }

  getProviderStatus() {
    return getNdviProviderStatus();
  }

  /**
   * Diagnóstico do provider GEE para /gee-health.
   * Copernicus é o provider ativo; GEE só pode ser usado com opt-in explícito.
   */
  getGeeHealth() {
    const status = getNdviProviderStatus();
    const engineLoaded = Boolean(this.geeClient?.isImplemented?.());
    const packageReady = this._geeReady({ packageMode: true });
    const primaryReady = this._geeReady();
    const effectiveProvider = primaryReady ? 'google_earth_engine' : 'copernicus_dataspace';

    let readiness = 'disabled_by_policy';
    if (packageReady || primaryReady) {
      readiness = 'ready';
    } else if (status.gee_usage_allowed && !status.gee_configured) {
      readiness = 'enabled_not_configured';
    } else if (status.gee_engine_requested && !engineLoaded) {
      readiness = 'enabled_engine_missing';
    }

    return {
      provider: effectiveProvider,
      gee_enabled: status.gee_enabled,
      gee_hidden: status.gee_hidden,
      gee_usage_allowed: status.gee_usage_allowed,
      gee_configured: status.gee_configured,
      gee_primary: status.gee_primary,
      gee_engine_loaded: engineLoaded,
      gee_package_preferred: status.gee_package_preferred,
      gee_package_ready: packageReady,
      copernicus_fallback: !packageReady && !primaryReady,
      copernicus_configured: status.copernicus_configured,
      storage_configured: status.storage_configured,
      readiness,
      advanced_modes_available: packageReady || primaryReady,
    };
  }

  _requireScope({ farmId, plotId }) {
    if (!farmId || String(farmId).trim() === '') {
      throw this._error('farm_id é obrigatório', 'farm_scope_required', 400);
    }
    if (!plotId || String(plotId).trim() === '') {
      throw this._error('plot_id é obrigatório', 'plot_scope_required', 400);
    }
  }

  _providerError(error, fallbackMessage) {
    if (error?.code && error?.status) {
      const err = new Error(error.message || fallbackMessage);
      err.code = ['INSUFFICIENT_COVERAGE', 'INVALID_GEOMETRY'].includes(error.code)
        ? error.code : 'NDVI_PROVIDER_ERROR';
      err.status =
        error.status === 504 ? 504 : error.status >= 500 ? 502 : error.status;
      err.details = {
        ...(error.details && typeof error.details === 'object' ? error.details : {}),
        provider_code: error.code,
        provider_message: error.message,
      };
      return err;
    }
    return this._error(fallbackMessage, 'NDVI_PROVIDER_ERROR', 502, {
      cause: error?.message,
    });
  }

  _error(message, code, status = 500, details = null) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    if (details && typeof details === 'object') {
      err.details = details;
    }
    return err;
  }
}

export default SoilSamplingNdviService;
